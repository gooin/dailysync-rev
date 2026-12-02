import fs from 'fs';
import path from 'path';
import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';

import {
    GARMIN_CN_PERSONAL_API_KEY_DEFAULT,
    GARMIN_GLOBAL_PERSONAL_API_KEY_DEFAULT,
    GARMIN_PERSONAL_API_BASE_URL_DEFAULT,
} from '../constant';

/**
 * 佳明 Personal API 客户端（只读）。
 * 只用于"源端"：拉取活动列表、下载原始 FIT。Personal API 不支持上传，目标端仍然走 @gooin/garmin-connect 账号密码登录。
 * 对外接口与 @gooin/garmin-connect 的 GarminConnect 保持鸭子类型兼容（getActivities / getActivity / downloadOriginalActivityData），
 * 这样 downloadGarminActivity、sync*、migrate* 的现有逻辑无需改动。
 *
 * 认证流程：POST {host}/personalapitoken-service/personal-api/personal-api-key/token，header `Authorization: ApiKey <key>`，
 * 响应体是纯文本 JWT（不是 JSON，有效期约 24 小时，无 refresh token）；之后所有请求使用 `Authorization: Bearer <jwt>`。
 *
 * 安全约定：key 和 JWT 绝不写入日志；axios 的原始错误对象带有完整请求头（含 Authorization），
 * 所以这里统一转换成只含状态码和截断响应体的 GarminPersonalApiError 再抛出，避免上层 console.error(err) 时泄露凭证。
 */

export type PersonalApiRegion = 'CN' | 'GLOBAL';

// 各区域的 Personal API host
const PERSONAL_API_HOST: Record<PersonalApiRegion, string> = {
    CN: 'https://personal.connectapi.garmin.cn',
    GLOBAL: 'https://personal.connectapi.garmin.com',
};
const REGION_LABEL: Record<PersonalApiRegion, string> = {
    CN: 'GarminCN',
    GLOBAL: 'GarminGlobal',
};

const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const ACTIVITY_LIST_PATH = '/activitylist-service/activities/search/activities';
const ACTIVITY_PATH = '/activity-service/activity/';
const DOWNLOAD_ACTIVITY_PATH = '/download-service/files/activity/';
// 轻量的鉴权校验接口
const VERIFY_PATH = '/userprofile-service/userprofile/settings';

// 佳明未公布单页上限，保守地每页最多取 50 条
const PAGE_SIZE = 50;
// 总尝试次数（含首次）：仅 429 / 5xx / 网络错误重试，其它 4xx 不重试
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
const MAX_RETRY_WAIT_MS = 60000;
const REQUEST_TIMEOUT_MS = 30000;
const DOWNLOAD_TIMEOUT_MS = 120000;
// JWT 距离过期不足该时间时，请求前主动重新交换
const TOKEN_REFRESH_MARGIN_MS = 60000;

export class GarminPersonalApiError extends Error {
    status?: number;

    constructor(message: string, status?: number) {
        super(message);
        this.name = 'GarminPersonalApiError';
        this.status = status;
    }
}

const READ_ONLY_HINT = 'Personal API 客户端为只读（read-only），仅可用于源端拉取数据，上传请使用账号密码登录的客户端';

const getPersonalApiKey = (region: PersonalApiRegion): string => {
    const key = region === 'CN' ? GARMIN_CN_PERSONAL_API_KEY_DEFAULT : GARMIN_GLOBAL_PERSONAL_API_KEY_DEFAULT;
    return (key ?? '').trim();
};

/**
 * 该区域是否配置了 Personal API Key
 */
export const hasPersonalApiKey = (region: PersonalApiRegion): boolean => getPersonalApiKey(region) !== '';

/**
 * 判断一个客户端是不是 Personal API 客户端（只读）
 */
export const isPersonalApiClient = (client: any): boolean => client?.isPersonalApi === true;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// 解析 Retry-After：秒数或 HTTP 日期
const parseRetryAfterMs = (value: unknown): number | undefined => {
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    const text = String(value).trim();
    const seconds = Number(text);
    if (Number.isFinite(seconds)) {
        return Math.max(0, seconds * 1000);
    }
    const dateMs = Date.parse(text);
    if (!Number.isNaN(dateMs)) {
        return Math.max(0, dateMs - Date.now());
    }
    return undefined;
};

// 从 JWT 的 exp 声明解析过期时间（毫秒）；解析失败返回 undefined，此时只靠 401 被动刷新
const decodeJwtExpMs = (jwt: string): number | undefined => {
    try {
        const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64').toString('utf8'));
        return typeof payload?.exp === 'number' ? payload.exp * 1000 : undefined;
    } catch (e) {
        return undefined;
    }
};

const bodyToText = (data: unknown): string => {
    if (data === undefined || data === null) {
        return '';
    }
    let text: string;
    if (Buffer.isBuffer(data)) {
        text = data.toString('utf8');
    } else if (typeof data === 'string') {
        text = data;
    } else {
        try {
            text = JSON.stringify(data);
        } catch (e) {
            text = String(data);
        }
    }
    // 这里只做较宽的上限保护；真正对外展示的 200 字符截断必须在脱敏之后进行（见 toError），否则凭证恰好跨过截断位置时会泄露前缀
    return text.replace(/\s+/g, ' ').trim().slice(0, 20000);
};

const requireActivityId = (activity: { activityId?: string | number }): string => {
    const activityId = activity?.activityId;
    if (activityId === undefined || activityId === null || activityId === '') {
        throw new GarminPersonalApiError('Missing activityId');
    }
    // 只允许纯数字，避免拼进 URL 路径时被注入
    if (!/^\d+$/.test(String(activityId))) {
        throw new GarminPersonalApiError(`非法的 activityId: ${String(activityId).slice(0, 40)}`);
    }
    return String(activityId);
};

export class GarminPersonalApiClient {
    // 标记：区别于 @gooin/garmin-connect 的客户端
    readonly isPersonalApi = true as const;
    readonly region: PersonalApiRegion;

    private readonly apiKey: string;
    private readonly baseUrl: string;
    private readonly retryBaseDelayMs: number;
    private token?: string;
    private tokenExpMs?: number;

    constructor(region: PersonalApiRegion, apiKey: string, baseUrl?: string, options: { retryBaseDelayMs?: number } = {}) {
        this.region = region;
        this.apiKey = apiKey.trim();
        this.baseUrl = (baseUrl || PERSONAL_API_HOST[region]).replace(/\/+$/, '');
        this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
        // 凭证字段不可枚举：默认选项下对整个客户端做 util.inspect / JSON.stringify 不会把 key 和 token 打印出来
        // （showHidden / %o 仍会显示，所以不要把客户端对象整个打进日志）
        for (const field of ['apiKey', 'token']) {
            Object.defineProperty(this, field, { value: (this as any)[field], writable: true, configurable: true, enumerable: false });
        }
    }

    // 兜底脱敏：错误信息里如果出现 key / JWT 一律替换；另外把 `Bearer xxx` / `ApiKey xxx` 形式的内容整体打码
    private redact(text: string): string {
        let result = text;
        for (const secret of [this.apiKey, this.token]) {
            if (secret) {
                result = result.split(secret).join('***');
            }
        }
        // 再按形状兜底：`Bearer xxx` / `ApiKey xxx`、JWT（eyJ...）、Personal API Key（GCDC_...）
        return result
            .replace(/\b(Bearer|ApiKey)\s+[^\s"',;]+/gi, '$1 ***')
            .replace(/eyJ[\w-]{5,}(?:\.[\w-]*){0,2}/g, '***')
            .replace(/GCDC_[^\s"',;]+/g, '***');
    }

    // 把 axios 错误转换成不带请求头的错误，防止凭证随错误对象被打印
    private toError(err: any, what: string): GarminPersonalApiError {
        const status: number | undefined = err?.response?.status;
        if (status !== undefined) {
            // 先脱敏再截断：凭证跨过截断位置时不会泄露前缀
            const body = this.redact(bodyToText(err.response.data)).slice(0, 200);
            return new GarminPersonalApiError(this.redact(`${what} 失败: HTTP ${status}${body ? ` ${body}` : ''}`), status);
        }
        const code = err?.code ? `[${err.code}] ` : '';
        return new GarminPersonalApiError(this.redact(`${what} 失败: ${code}${err?.message ?? err}`));
    }

    /**
     * 发送一次请求，仅对 429 / 5xx / 网络错误做指数退避重试（总共最多 MAX_ATTEMPTS 次，优先遵守 Retry-After）；其它错误直接抛出。
     * 请求是串行的，不做并发。
     */
    private async send(config: AxiosRequestConfig, what: string): Promise<AxiosResponse> {
        let lastError: GarminPersonalApiError | undefined;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            try {
                return await axios.request({ timeout: REQUEST_TIMEOUT_MS, ...config, baseURL: this.baseUrl });
            } catch (err) {
                lastError = this.toError(err, what);
                const status: number | undefined = err?.response?.status;
                // 没有响应但发出了请求 = 连接/超时等网络错误
                const isNetworkError = !!err?.isAxiosError && !err?.response && !!err?.request;
                const retryable = isNetworkError || status === 429 || (status !== undefined && status >= 500 && status <= 599);
                if (!retryable || attempt === MAX_ATTEMPTS) {
                    throw lastError;
                }
                const backoffMs = this.retryBaseDelayMs * 2 ** (attempt - 1);
                const retryAfterMs = parseRetryAfterMs(err?.response?.headers?.['retry-after']);
                const waitMs = Math.min(MAX_RETRY_WAIT_MS, Math.max(backoffMs, retryAfterMs ?? 0));
                console.log(`GarminPersonalApi: ${lastError.message}，${waitMs}ms 后重试 (${attempt}/${MAX_ATTEMPTS - 1})`);
                await sleep(waitMs);
            }
        }
        // 理论上走不到：循环内要么 return 要么 throw
        throw lastError ?? new GarminPersonalApiError(`${what} 失败`);
    }

    /**
     * 用 API Key 换取 JWT（响应体是纯文本 JWT，不是 JSON）
     */
    private async exchangeToken(): Promise<void> {
        let response: AxiosResponse;
        try {
            response = await this.send({
                method: 'POST',
                url: TOKEN_PATH,
                headers: { Authorization: `ApiKey ${this.apiKey}` },
                responseType: 'text',
                // 关闭默认的 JSON 解析，保持原始文本
                transformResponse: [(data: any) => data],
            }, 'Personal API 令牌交换');
        } catch (err) {
            if (err instanceof GarminPersonalApiError && (err.status === 401 || err.status === 403)) {
                throw new GarminPersonalApiError(`${err.message}（API Key 无效、已过期或已被撤销，请重新生成）`, err.status);
            }
            throw err;
        }

        const token = typeof response.data === 'string' ? response.data.trim().replace(/^"|"$/g, '') : '';
        if (!/^[\w-]+\.[\w-]+\.[\w-]*$/.test(token)) {
            throw new GarminPersonalApiError('Personal API 令牌交换失败: 返回内容不是预期的 JWT 字符串');
        }
        this.token = token;
        this.tokenExpMs = decodeJwtExpMs(token);
    }

    private isTokenExpiringSoon(): boolean {
        return this.tokenExpMs !== undefined && Date.now() >= this.tokenExpMs - TOKEN_REFRESH_MARGIN_MS;
    }

    /**
     * 带 Bearer 鉴权的请求；遇到 401（令牌过期/被撤销）时重新交换一次令牌再重试，仍然 401 则抛出
     */
    private async request(config: AxiosRequestConfig, what: string): Promise<AxiosResponse> {
        if (!this.token || this.isTokenExpiringSoon()) {
            await this.exchangeToken();
        }
        const withAuth = (): AxiosRequestConfig => ({
            ...config,
            headers: { ...config.headers, Authorization: `Bearer ${this.token}` },
        });
        try {
            return await this.send(withAuth(), what);
        } catch (err) {
            if (!(err instanceof GarminPersonalApiError) || err.status !== 401) {
                throw err;
            }
            console.log('GarminPersonalApi: 令牌已失效 (401)，重新交换令牌后重试一次');
            await this.exchangeToken();
            return this.send(withAuth(), what);
        }
    }

    /**
     * 登录校验：交换令牌并调用一个轻量接口确认令牌可用
     */
    async verify(): Promise<void> {
        await this.exchangeToken();
        await this.request({ method: 'GET', url: VERIFY_PATH }, 'Personal API 鉴权校验');
    }

    /**
     * 活动列表（按时间倒序）。内部按每页 PAGE_SIZE 条分页，这样 getActivities(0, 999) 在接口限制单页数量时也能取全。
     * 只有拿到空页才认为已到尽头（不依赖"短页"判断，避免接口单页上限小于 PAGE_SIZE 时被误判为结束而漏数据）。
     */
    async getActivities(start = 0, limit = 20): Promise<any[]> {
        const wanted = Math.max(0, Math.floor(Number(limit) || 0));
        let offset = Math.max(0, Math.floor(Number(start) || 0));
        const result: any[] = [];
        while (result.length < wanted) {
            const size = Math.min(PAGE_SIZE, wanted - result.length);
            const response = await this.request({
                method: 'GET',
                url: ACTIVITY_LIST_PATH,
                params: { start: offset, limit: size },
            }, 'Personal API 获取活动列表');
            const page = response.data;
            if (!Array.isArray(page)) {
                throw new GarminPersonalApiError('Personal API 获取活动列表失败: 返回内容不是数组');
            }
            if (page.length === 0) {
                break;
            }
            // 接口返回条数可能多于请求的（不应发生），多余的丢弃以保证 limit 语义
            result.push(...page.slice(0, wanted - result.length));
            offset += page.length;
        }
        return result;
    }

    /**
     * 活动摘要
     */
    async getActivity(activity: { activityId: string | number }): Promise<any> {
        const activityId = requireActivityId(activity);
        const response = await this.request({
            method: 'GET',
            url: `${ACTIVITY_PATH}${activityId}`,
        }, `Personal API 获取活动 ${activityId}`);
        const data = response.data;
        if (data && typeof data === 'object' && !Array.isArray(data)) {
            // 后续 downloadOriginalActivityData 依赖 activityId，保证一定存在
            return { ...data, activityId: data.activityId ?? activityId };
        }
        return data;
    }

    /**
     * 下载原始数据 zip（内含 <activityId>_ACTIVITY.fit），保存为 `${dir}/${activityId}.zip`，与 @gooin/garmin-connect 保持一致。
     * Personal API 不支持 tcx / gpx / kml 导出，只支持 zip。
     */
    async downloadOriginalActivityData(activity: { activityId: string | number }, dir: string, type = 'zip'): Promise<void> {
        if (type !== 'zip') {
            throw new GarminPersonalApiError(`Personal API 仅支持下载 zip（内含 FIT），不支持 ${type} 格式`);
        }
        const activityId = requireActivityId(activity);
        fs.mkdirSync(dir, { recursive: true });
        const response = await this.request({
            method: 'GET',
            url: `${DOWNLOAD_ACTIVITY_PATH}${activityId}`,
            responseType: 'arraybuffer',
            timeout: DOWNLOAD_TIMEOUT_MS,
        }, `Personal API 下载活动 ${activityId}`);
        const buffer = Buffer.from(response.data);
        // zip 文件头 "PK"；不是 zip 说明接口返回了异常内容，提前报错而不是让后面的解压报晦涩的错
        if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
            throw new GarminPersonalApiError(`Personal API 下载活动 ${activityId} 失败: 返回内容不是 zip 文件`);
        }
        fs.writeFileSync(path.join(dir, `${activityId}.zip`), buffer);
    }

    /**
     * Personal API 只读，不支持上传
     */
    async uploadActivity(..._args: any[]): Promise<never> {
        throw new GarminPersonalApiError(`${READ_ONLY_HINT}，不支持 uploadActivity`);
    }
}

// 这些属性可能被 Promise / 序列化 / 调试工具探测，必须放行（尤其是 then，否则 await 客户端会出问题）
const PASSTHROUGH_PROPS = new Set(['then', 'toJSON', 'inspect', 'constructor', 'asymmetricMatch', '$$typeof', 'nodeType']);

/**
 * 只读视图：访问客户端上不存在的成员（如 getUserProfile、url、client、wellness 相关方法）时直接抛出明确的只读错误，
 * 避免上层误把 Personal API 客户端当成完整的 GarminConnect 使用后得到 undefined 之类的隐晦错误。
 */
const toReadOnlyView = (client: GarminPersonalApiClient): GarminPersonalApiClient =>
    new Proxy(client, {
        get(target, prop) {
            if (typeof prop === 'symbol' || prop in target || PASSTHROUGH_PROPS.has(prop)) {
                const value = Reflect.get(target, prop, target);
                // 方法绑定到原始对象，内部读写私有状态时不再经过 Proxy
                return typeof value === 'function' ? value.bind(target) : value;
            }
            throw new GarminPersonalApiError(`${READ_ONLY_HINT}，不支持 ${prop}`);
        },
    });

// 测试钩子的 host 只允许：
//  - 本机回环地址，且必须是原样写出的 localhost / 127.0.0.1 / [::1]（http 或 https，可带端口和路径）；
//  - Garmin 官方域名 garmin.com / garmin.cn 及其子域名（仅 https）。
// 直接匹配原始字符串，不依赖 URL 解析的结果：WHATWG URL、axios 0.24 用的旧版 url.parse 和系统解析器对
// `;` `@` `#`、八进制写法等处理并不一致（例如 `http://0177.0.0.1` 被 URL 当成 127.0.0.1，系统却解析成公网的 177.0.0.1；
// `https://evil.com;.garmin.com` 在 URL 里 host 属于 garmin.com，实际却会连到 evil.com），
// 只接受规范写法就不会有歧义，避免配置失误时把 API Key 发往其它主机
const LOOPBACK_BASE_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/[\w.\-/]*)?$/;
const GARMIN_BASE_URL = /^https:\/\/([a-z0-9-]+\.)*garmin\.(com|cn)(:\d{1,5})?(\/[\w.\-/]*)?$/;
export const isAllowedBaseUrl = (value: string): boolean => LOOPBACK_BASE_URL.test(value) || GARMIN_BASE_URL.test(value);

/**
 * 获取 Personal API 客户端。
 * - 该区域没有配置 Personal API Key：返回 undefined（调用方应走原有账号密码登录）
 * - 已配置：交换令牌并做一次轻量校验，成功返回客户端；失败抛出（不含 key / JWT 的）错误，由调用方决定是否回退
 */
export const getPersonalApiClient = async (region: PersonalApiRegion): Promise<GarminPersonalApiClient | undefined> => {
    const apiKey = getPersonalApiKey(region);
    if (!apiKey) {
        return undefined;
    }
    // 测试钩子：GARMIN_PERSONAL_API_BASE_URL 可把 host 指向本地 mock 服务；正常使用不设置
    const baseUrlOverride = GARMIN_PERSONAL_API_BASE_URL_DEFAULT.trim();
    if (baseUrlOverride && !isAllowedBaseUrl(baseUrlOverride)) {
        throw new GarminPersonalApiError('GARMIN_PERSONAL_API_BASE_URL 只允许指向本机地址或 Garmin 官方域名（https），已拒绝，避免把 API Key 发往其它主机');
    }
    const client = new GarminPersonalApiClient(region, apiKey, baseUrlOverride || undefined);
    await client.verify();
    console.log(`${REGION_LABEL[region]}: login by Personal API key${baseUrlOverride ? ` (测试 host: ${baseUrlOverride})` : ''}`);
    return toReadOnlyView(client);
};
