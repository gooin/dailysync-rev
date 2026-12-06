import {
    GARMIN_GLOBAL_PASSWORD_DEFAULT,
    GARMIN_GLOBAL_USERNAME_DEFAULT,
    GARMIN_MIGRATE_NUM_DEFAULT,
    GARMIN_MIGRATE_START_DEFAULT, GARMIN_SYNC_NUM_DEFAULT,
} from '../constant';
import { getGaminCNClient } from './garmin_cn';
import { GarminClientType } from './type';
import { downloadGarminActivity, printMigrationProgress, uploadGarminActivity } from './garmin_common';
import { logMigrationFailure, MIGRATE_GLOBAL2CN_LOG_NAME } from './migration_logger';
import { number2capital, toSafeInt } from './number_tricks';
const core = require('@actions/core');
import _ from 'lodash';
import { getSessionFromDB, getSyncCursor, initDB, saveSessionToDB, setSyncCursor, updateSessionToDB } from './sqlite';
import { getSessionFromEnv } from './garmin_session_env';
import {
    getGarminWellnessMigrateDays,
    isGarminWellnessSyncEnabled,
    migrateGarminWellnessByDateRange,
    syncGarminWellnessRecentDays,
} from './garmin_wellness';
import { getPersonalApiClient, hasPersonalApiKey, isPersonalApiClient } from './garmin_personal';

const { GarminConnect } = require('@gooin/garmin-connect');

const GARMIN_GLOBAL_USERNAME = process.env.GARMIN_GLOBAL_USERNAME ?? GARMIN_GLOBAL_USERNAME_DEFAULT;
const GARMIN_GLOBAL_PASSWORD = process.env.GARMIN_GLOBAL_PASSWORD ?? GARMIN_GLOBAL_PASSWORD_DEFAULT;
const GARMIN_MIGRATE_NUM = process.env.GARMIN_MIGRATE_NUM ?? GARMIN_MIGRATE_NUM_DEFAULT;
const GARMIN_MIGRATE_START = process.env.GARMIN_MIGRATE_START ?? GARMIN_MIGRATE_START_DEFAULT;
const GARMIN_SYNC_NUM = process.env.GARMIN_SYNC_NUM ?? GARMIN_SYNC_NUM_DEFAULT;
// 自动翻页开关：GARMIN_MIGRATE_AUTO_PAGE=0 时只跑一批（从 GARMIN_MIGRATE_START 开始、数量 GARMIN_MIGRATE_NUM），方便调试
const AUTO_PAGE_ENABLED = !['0', 'false', 'off'].includes(String(process.env.GARMIN_MIGRATE_AUTO_PAGE ?? '').toLowerCase());

export const getGaminGlobalClient = async (): Promise<GarminClientType> => {
    if (_.isEmpty(GARMIN_GLOBAL_USERNAME) || _.isEmpty(GARMIN_GLOBAL_PASSWORD)) {
        const errMsg = '请填写国际区用户名及密码：GARMIN_GLOBAL_USERNAME,GARMIN_GLOBAL_PASSWORD';
        core.setFailed(errMsg);
        return Promise.reject(errMsg);
    }

    const GCClient = new GarminConnect({username: GARMIN_GLOBAL_USERNAME, password: GARMIN_GLOBAL_PASSWORD});

    try {
        await initDB();

        const envSession = getSessionFromEnv('GLOBAL');
        if (envSession) {
            console.log('GarminGlobal: login by env session');
            await GCClient.loadToken(envSession.oauth1, envSession.oauth2);
            const currentSession = await getSessionFromDB('GLOBAL');
            if (currentSession) {
                await updateSessionToDB('GLOBAL', GCClient.exportToken());
            } else {
                await saveSessionToDB('GLOBAL', GCClient.exportToken());
            }
        } else {
            const currentSession = await getSessionFromDB('GLOBAL');
            if (!currentSession) {
                await GCClient.login();
                await saveSessionToDB('GLOBAL', GCClient.exportToken());
            } else {
                //  Wrap error message in GCClient, prevent terminate in github actions.
                try {
                    console.log('GarminGlobal: login by saved session');
                    await GCClient.loadToken(currentSession.oauth1, currentSession.oauth2);
                } catch (e) {
                    // 只在登录默认session登录失败，catch到登录错误，需要重新登录时注册sessionChange事件
                    console.log('Warn: renew GarminGlobal session..');
                    await GCClient.login(GARMIN_GLOBAL_USERNAME, GARMIN_GLOBAL_PASSWORD);
                    await updateSessionToDB('GLOBAL', GCClient.exportToken());

                }

            }
        }
        const userInfo = await GCClient.getUserProfile();
        const { fullName, userName: emailAddress, location } = userInfo;
        if (!emailAddress) {
            throw Error('佳明国际区登录失败，请检查填入的账号密码或您的网络环境')
        }
        console.log('Garmin userInfo global', { fullName, emailAddress, location });
        return GCClient;
    } catch (err) {
        console.error(err);
        core.setFailed(err);
    }
};

/**
 * 获取国际区"源端"客户端（国际区作为源端时使用：只读拉取活动列表 / 下载原始 FIT）。
 * - 配置了 GARMIN_GLOBAL_PERSONAL_API_KEY：优先使用 Personal API，不做账号密码登录
 * - 未配置：与原有行为完全一致，直接走 getGaminGlobalClient()
 * - 已配置但初始化失败（令牌交换被拒绝、网络错误等）：打印警告（不含密钥）；
 *   有账号密码则回退到 getGaminGlobalClient()，没有则抛错
 * 目标端始终使用 getGaminGlobalClient()，因为 Personal API 只读，无法上传。
 */
export const getGaminGlobalSourceClient = async (): Promise<GarminClientType> => {
    if (!hasPersonalApiKey('GLOBAL')) {
        return getGaminGlobalClient();
    }

    try {
        const personalClient = await getPersonalApiClient('GLOBAL');
        if (personalClient) {
            return personalClient;
        }
    } catch (err) {
        const reason = err?.message ?? String(err);
        console.log(`Warn: GarminGlobal Personal API 初始化失败: ${reason}`);
        if (_.isEmpty(GARMIN_GLOBAL_USERNAME) || _.isEmpty(GARMIN_GLOBAL_PASSWORD)) {
            throw new Error(`国际区 Personal API 初始化失败，且未配置国际区账号密码，无法回退登录: ${reason}`);
        }
        console.log('Warn: GarminGlobal 回退到账号密码登录');
    }
    return getGaminGlobalClient();
};

// Wellness 下载依赖旧版登录接口（client.url / client.client.get），Personal API 没有对应接口：
// 源端是 Personal API 客户端时，需要额外用账号密码登录一个旧版客户端；本来就是旧版客户端则直接复用
const getGlobalWellnessSourceClient = async (sourceClient: GarminClientType): Promise<GarminClientType> => {
    if (!isPersonalApiClient(sourceClient)) {
        return sourceClient;
    }
    console.log('Garmin wellness: Personal API 不支持 Wellness 数据下载，国际区源端需要账号密码登录');
    return getGaminGlobalClient();
};

export const migrateGarminGlobalActivities2GarminCN = async (
    clientGlobal: GarminClientType,
    clientCn: GarminClientType,
    count = 200,
) => {
    // GARMIN_MIGRATE_NUM 作为每页条数；GARMIN_MIGRATE_START 从 1 开始计数（1=最新一条活动），内部换算成 API 需要的 0-based 偏移
    const batchSize = toSafeInt(GARMIN_MIGRATE_NUM, count);
    const startOffset = Math.max(0, toSafeInt(GARMIN_MIGRATE_START, 1) - 1);

    if (!clientGlobal || !clientCn) {
        throw new Error('佳明登录失败，无法开始迁移');
    }


    // 先拉一次全量列表拿总数用于进度展示（该接口对 limit 不截断，999 足够大）
    const totalActs = await clientGlobal.getActivities(startOffset, 999);
    const totalCount = totalActs?.length ?? 0;
    if (totalCount === 0) {
        console.log('国际区没有待迁移的活动');
        return;
    }
    // 预先拉取国区已有活动用于快速查重：重复的直接跳过，不再下载+上传（全量重复时整个校验只需几秒）
    // 查重键用 开始时间|取整时长：两侧 activityName 语言不同（CN 中文 / Global 英文），不能拿活动名比对
    const cnExisting = await clientCn.getActivities(0, 999);
    const existingKeys = new Set<string>((cnExisting ?? []).map((a: any) => `${a.startTimeLocal}|${Math.round(a.duration ?? 0)}`));
    const preDupCount = totalActs.filter((a: any) => existingKeys.has(`${a.startTimeLocal}|${Math.round(a.duration ?? 0)}`)).length;
    const modeNote = AUTO_PAGE_ENABLED ? '' : `（单批调试模式：仅处理从 ${startOffset} 起的 ${batchSize} 条）`;
    console.log(`国际区待迁移活动共 ${totalCount} 条，其中重复跳过 ${preDupCount} 条，需上传 ${totalCount - preDupCount} 条，预计耗时 ${Math.round(((totalCount - preDupCount) * 4) / 60)}~${Math.round(((totalCount - preDupCount) * 6) / 60)} 分钟${modeNote}`);

    let pageIndex = startOffset;
    let processedTotal = 0;
    let uploadedCount = 0;
    let duplicateCount = 0;
    let failedCount = 0;
    // 防止接口异常时死循环：自动翻页最多 500 页；关闭自动翻页时只跑一批
    const MAX_PAGES = AUTO_PAGE_ENABLED ? 500 : 1;
    for (let page = 0; page < MAX_PAGES; page++) {
        // 从佳明国际区读取活动数据
        const actSlices = await clientGlobal.getActivities(pageIndex, batchSize);
        if (!actSlices || actSlices.length === 0) {
            break;
        }

        for (let j = 0; j < actSlices.length; j++) {
            const act = actSlices[j];
            const actKey = `${act.startTimeLocal}|${Math.round(act.duration ?? 0)}`;
            if (existingKeys.has(actKey)) {
                // 国区已存在同时间+同时长的活动，直接跳过（不下载不上传）
                processedTotal++;
                duplicateCount++;
                printMigrationProgress(processedTotal, totalCount, act, 'duplicate');
                continue;
            }
            // 下载佳明原始数据
            const filePath = await downloadGarminActivity(act.activityId, clientGlobal);
            // 上传到佳明中国区
            const { status, error } = await uploadGarminActivity(filePath, clientCn);
            processedTotal++;
            if (status === 'uploaded') {
                uploadedCount++;
                existingKeys.add(actKey); // 本次上传成功，纳入查重集合，避免源列表内重复条目二次上传
            } else if (status === 'duplicate') {
                duplicateCount++;
            } else {
                failedCount++;
                logMigrationFailure(MIGRATE_GLOBAL2CN_LOG_NAME, `上传失败: 【${act.activityName}】 ${act.startTimeLocal} 活动ID: ${act.activityId} 文件: ${filePath} 错误: ${error?.message ?? error}`);
                // 非 TTY 模式进度条静默，失败条目单独打印保证可见
                console.log(`上传失败: 【${act.activityName}】 ${act.startTimeLocal} 活动ID: ${act.activityId} 错误: ${error?.message ?? error}`);
            }
            printMigrationProgress(processedTotal, totalCount, act, status, j === actSlices.length - 1);
            // 等待2秒，避免API请求太过频繁
            // await new Promise(resolve => setTimeout(resolve, 2000));
        }

        pageIndex += actSlices.length;
        // 取到的数量不足一页，说明已到最早一条活动
        if (actSlices.length < batchSize) {
            break;
        }
    }
    console.log(`迁移结束：共处理 ${processedTotal} 条（成功 ${uploadedCount}，重复跳过 ${duplicateCount}，失败 ${failedCount}），失败明细见 log/${MIGRATE_GLOBAL2CN_LOG_NAME}_*_failed.log`);
};

export const migrateGarminGlobal2GarminCN = async (count = 200) => {
    const clientGlobal = await getGaminGlobalSourceClient();
    const clientCn = await getGaminCNClient();

    await migrateGarminGlobalActivities2GarminCN(clientGlobal, clientCn, count);
};

export const migrateAllGarminGlobal2GarminCN = async (count = 200) => {
    const clientGlobal = await getGaminGlobalSourceClient();
    const clientCn = await getGaminCNClient();

    await migrateGarminGlobalActivities2GarminCN(clientGlobal, clientCn, count);
    // 只有真正要迁移 Wellness 时才需要旧版源端客户端（否则源端全程不做账号密码登录）
    const wellnessClientGlobal = getGarminWellnessMigrateDays() > 0 ? await getGlobalWellnessSourceClient(clientGlobal) : clientGlobal;
    await migrateGarminWellnessByDateRange(wellnessClientGlobal, clientCn);
};

export const syncGarminGlobalActivities2GarminCN = async (
    clientGlobal: GarminClientType,
    clientCN: GarminClientType,
) => {
    // 增量同步游标：上次成功同步到的国际区活动开始时间（存于 db/garmin.db）；
    // 无游标（首次运行）时以目标端最新活动为基准；之后从游标位置翻页取新增活动，不再有"只检查最近 N 条"的限制
    const cursor = await getSyncCursor('GLOBAL2CN');
    const latestSyncedStartTime = cursor?.lastSyncStartTime
        ?? (await clientCN.getActivities(0, 1))[0]?.startTimeLocal
        ?? '0';
    if (!cursor?.lastSyncStartTime) {
        console.log(`首次同步，基准为目标端最新活动开始时间: 【 ${latestSyncedStartTime} 】`);
    }

    // GARMIN_SYNC_NUM 作为每页条数；自动翻页直到游标位置，一次新增任意多条都不会漏同步
    const batchSize = toSafeInt(GARMIN_SYNC_NUM, 10);
    let pageIndex = 0;
    let actualNewActivityCount = 0;
    let duplicateCount = 0;
    let failedCount = 0;
    let lastProcessedStartTime: string | undefined;
    let latestSourceAct: any;
    // 防止接口异常时死循环：最多 500 页
    outer:
    for (let page = 0; page < 500; page++) {
        const globalActs = await clientGlobal.getActivities(pageIndex, batchSize);
        if (!globalActs || globalActs.length === 0) {
            break;
        }
        if (!latestSourceAct) {
            latestSourceAct = globalActs[0]; // 列表按时间倒序，第一页第一条即最新活动
        }
        // 页内最旧一条已 <= 游标：更早的活动都已同步过，不用再取下一页
        const reachedCursor = (globalActs[globalActs.length - 1]?.startTimeLocal ?? '0') <= latestSyncedStartTime;
        // fix: #18 —— 列表按时间倒序，翻回正序从旧到新上传
        _.reverse(globalActs);
        for (const globalAct of globalActs) {
            if (globalAct.startTimeLocal <= latestSyncedStartTime) {
                // 页内混合了已同步过的旧活动，跳过
                continue;
            }
            // 下载佳明原始数据
            const filePath = await downloadGarminActivity(globalAct.activityId, clientGlobal);
            // 上传到佳明中国区
            console.log(`本次开始向中国区上传第 ${number2capital(actualNewActivityCount + 1)} 条数据，【 ${globalAct.activityName} 】，开始于 【 ${globalAct.startTimeLocal} 】，活动ID: 【 ${globalAct.activityId} 】`);
            const { status } = await uploadGarminActivity(filePath, clientCN);
            if (status === 'uploaded') {
                actualNewActivityCount++;
                // 游标取本批所有已处理条目中的最新一条（跨页时不能只取最后处理的条目，否则会倒退）
                if (!lastProcessedStartTime || globalAct.startTimeLocal > lastProcessedStartTime) {
                    lastProcessedStartTime = globalAct.startTimeLocal;
                }
            } else if (status === 'duplicate') {
                duplicateCount++;
                // 目标端已有同时间+同时长的活动，视为已同步
                if (!lastProcessedStartTime || globalAct.startTimeLocal > lastProcessedStartTime) {
                    lastProcessedStartTime = globalAct.startTimeLocal;
                }
            } else {
                failedCount++;
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
        pageIndex += globalActs.length;
        if (reachedCursor || globalActs.length < batchSize) {
            break;
        }
    }

    if (failedCount === 0 && lastProcessedStartTime) {
        await setSyncCursor('GLOBAL2CN', lastProcessedStartTime);
        console.log(`同步完成：新增 ${actualNewActivityCount} 条（重复 ${duplicateCount} 条），已记录同步游标 【 ${lastProcessedStartTime} 】`);
    } else if (failedCount === 0) {
        console.log(`没有要同步的活动内容, 最近的活动:  【 ${latestSourceAct?.activityName ?? '未知'} 】, 开始于: 【 ${latestSourceAct?.startTimeLocal ?? '-'} 】`);
    } else {
        console.log(`同步结束：新增 ${actualNewActivityCount} 条，重复 ${duplicateCount} 条，失败 ${failedCount} 条；存在失败，同步游标未推进，下次同步将重试失败条目`);
    }
};

export const syncGarminGlobal2GarminCN = async () => {
    const clientCN = await getGaminCNClient();
    const clientGlobal = await getGaminGlobalSourceClient();

    await syncGarminGlobalActivities2GarminCN(clientGlobal, clientCN);
};

export const syncAllGarminGlobal2GarminCN = async () => {
    const clientCN = await getGaminCNClient();
    const clientGlobal = await getGaminGlobalSourceClient();

    await syncGarminGlobalActivities2GarminCN(clientGlobal, clientCN);
    // 只有 Wellness 同步开启时才需要旧版源端客户端（否则源端全程不做账号密码登录）
    const wellnessClientGlobal = isGarminWellnessSyncEnabled() ? await getGlobalWellnessSourceClient(clientGlobal) : clientGlobal;
    await syncGarminWellnessRecentDays(wellnessClientGlobal, clientCN);
};
