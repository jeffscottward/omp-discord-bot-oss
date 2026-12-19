import { boardDelete, guardRest, ownerDelete } from "./channels/fmguard.ts";
import { reportImageFiles } from "./format/reportimages.ts";
import { tapFailed } from "./ask/tapfailed.ts";
import { speakInPlace } from "./voice/speakedit.ts";
import { onHook } from "./board/fileclaims.ts";
import { ownerNtfy } from "./ops/ownerntfy.ts";
import { RESUME_PREFIX, resumeDecision, pauseNotice, clearStoppedButtonsOnQuoteSteer } from "./jobs/resumebtn.ts";
import { spawnSync } from "node:child_process";
import { channelMention, mentionable, setMentionCheck } from "./format/mention.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watchFile, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import {
  StringSelectMenuBuilder,
  type MessageActionRowComponentBuilder,
  DiscordAPIError,
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  type ThreadChannel,
  type Interaction,
  ApplicationCommandOptionType,
  type ApplicationCommandDataResolvable,
  ButtonStyle,
  type ChatInputCommandInteraction,
  ChannelType,
  ComponentType,
  Client,
  Events,
  GatewayIntentBits,
  type Message,
  MessageFlags,
  MessageType,
  ModalBuilder,
  type ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
  Partials,
  type SendableChannels,
  ThreadAutoArchiveDuration,
  ApplicationCommandType,
  ChannelSelectMenuBuilder,
  type ChannelSelectMenuInteraction,
  type MessageContextMenuCommandInteraction,
  type Channel,
  type MessageReaction,
  type PartialMessageReaction,
  type StringSelectMenuInteraction,
  type TextChannel,
} from "discord.js";
import { blockFromContent } from "./format/blocks.ts";
import { ChannelGuideBoard, isChannelGuide, type ChannelGuideTarget } from "./board/channelguide.ts";
import { BUSY_TEXT, buttonAllowed, FIRSTMATE_PANE, FirstmateSender, SEND_BUTTON_ID } from "./channels/firstmate.ts";
import { isProviderRefusal, newestJsonl, resetFirstmate, resetNotice } from "./providers/cyberreset.ts";
import { checkApiFallback } from "./providers/apifallback.ts";
import type { LinkButton } from "./mirror/heeler.ts";
import { approvalButtons, Approvals, APPROVE_PREFIX, DENIED_LINE, DENY_PREFIX } from "./ask/approvals.ts";
import { activeButtonRuns } from "../gate/run.ts";
import { listPosted } from "../gate/queue.ts";
import { editReopening, goneOrRetry, JANITOR_LINES, messageRef, readJanitorState, runButtonJanitor, strippedRows, TEST_CLOSE_REASON, THREAD_ARCHIVED, withLine } from "./ask/buttonjanitor.ts";
import { addStackJobs, isStackJobLive, readStackJobs, type StackJobRecord } from "./mirror/stackjobs.ts";
import { clearStaleButtonTap, clearStaleModalTap, filledRepeatMessageIds } from "./ask/stalebutton.ts";
import { CROWN_PREFIX, CrownLogin } from "./ops/crownlogin.ts";
import { feedFetchGone, PersonalFeed, PFEED_BUTTON_PREFIX, PFEED_MODAL_PREFIX, type FeedChannel } from "./ops/personalfeed.ts";
import { AAR_PREFIX, AarProposalQueue, DAILY_AAR_POST_RE, type AarChannel } from "./ops/aar-queue.ts";
import { FeedStore } from "./pfeed/store.ts";
import { gwsRead } from "./pfeed/gwsread.ts";
import { parseMessage, type GmailMessage } from "./pfeed/gmailparse.ts";
import { extractAttachments } from "./format/attach.ts";
import { gateOff as pictureGateOff, pictureCheck, pictureStats, primePictureRules } from "./format/picturegate.ts";
import { isVoice, transcribe, transcribeFile } from "./voice/voice.ts";
import { postVoiceHeader, voiceHeaderParts } from "./voice/voicehead.ts";
import { speakable, synthesize } from "./voice/speech.ts";
import { BRIDGE_ACK, CallSpeaker, CallTurn, callNeedsStart, callPlan, EarlySpeech, type CallVoice } from "./voice/callspeech.ts";
import * as voicepick from "./voice/voicepick.ts";
import { answerLabel, leavesOpen, loopBreakLine, planReask, ReaskBreaker, reaskKey } from "./ask/reask.ts";
import { closedMenuContext, jevMenuJudge, matchMenuAnswer, menuCandidates, type MenuCandidate } from "./ask/textanswer.ts";
import { createShadowJudge, formatShadowCardNote, recordShadowCard, resolveAdvisorReaskTarget, runAnswerShadow, ShadowNudgeCap } from "./ask/answershadow.ts";
import { ASK_PREFIX, AskStore, answersText, shortLabel, dropRepeatedQuestions, extractAsk, isOtherOption, lateHeader, menuTotal, recoverLine, TapBatcher, type AskPointer, type AskQuestion, type AskRelay, type AnswerVia, type LateKind } from "./ask/ask.ts";
import { closeMoves, findMoves, menuUrl, movedLine, ONE_MENU_WINDOW_MS, stillMovable, type MenuMove } from "./ask/onemenu.ts";
import { isReset as isLocalReset, LocalModelChat, routeMessage } from "./providers/localmodel.ts";
import { instanceFor, LocalOmpChat, MODEL as LOCAL_OMP_MODEL, routeMessage as routeLocalOmp } from "./jobs/localomp.ts";
import { LABEL as VENICE_LABEL, MODEL_ID as VENICE_MODEL_ID, PROVIDER as VENICE_PROVIDER, veniceProfile } from "./providers/venice.ts";
import { DEFAULT_TOOLS as UNCENSORED_TOOLS, LABEL as UNCENSORED_LABEL, MODEL_ID as UNCENSORED_MODEL_ID, PROVIDER as UNCENSORED_PROVIDER, uncensoredProfile } from "./channels/firstmate-uncensored.ts";
import { DoneFollowUps, followUpText, isDoneEmoji, isOwnerDone, markOwnerDone } from "./channels/reactdone.ts";
import { IDLE_ARCHIVE_MIN, ThreadFollow, activeStacks, planThreadKeep } from "./channels/threadfollow.ts";
import { ALERT_CHANNELS, AUTH_DROPS_CHANNEL_ID, BOT_ENV_FILE, channelRunOverrides, CONFIG, CONFIG_FILE, commandEnabled, DASHBOARD_BASE_URL, DEV_CHANNEL_ID, FIRSTMATE_CHANNEL_ID, FIRSTMATE_SESSION, FM_DIR, HOST_LABEL, LOCAL_MODEL_CHANNEL_ID, NEEDS_YOU_CHANNEL_ID, SESSIONS_DIR, STATE_DIR, CHANNELS, GUILD_ID, IDLE_TIMEOUT_MS, MAX_CONCURRENT, OMP_BIN, OWNER_ID, reloadChannels, RUN_TIMEOUT_MS, trusted, VOICE_CHANNEL_ID, VOICE_FALLBACK_CHANNEL_ID, VOICE_TRANSCRIPT_CHANNEL_ID, WORKING_EMOJI } from "./config.ts";
import { formatMachineLine } from "./mirror/hostlabel.ts";
import { answerNoteLine, askLinkLine, formatResolvedPointer, jobAskChannel, menuFallback, needsAskLink, pointerIsStale, pointerTargets, resolveAnswerAnchor, type PointerResolution } from "./ask/asklink.ts";
import { answeredMenuIds, invalidateOwnerStepCache, isAlert, isTradingCard, NeedsYouBoard, openMenuMsgIds, readAskSets, readItems, setOwnerStepSource, supersededSets, type BoardChannel, type MenuSource } from "./board/needsyou.ts";
import { boardMark, loadProviderEmojis, makerOf, sessionFast, sessionModel, sessionThinking, thinkMark } from "./providers/provider.ts";
import { AGE_REPOST_MS, herdrPlace, isMasterBoard, jobHost, MASTER_QUEUE_CHANNEL_NAME, masterFinishHooks, MasterQueueBoard, MasterQueueChannelResolver, saveMasterQueueChannelId, TITLE_MAX, parseHerdrPanes, parseHerdrTabs, queueBoxAllowed, type HerdrPane, type HerdrTab, type JobPlace, type LiveJob } from "./board/masterqueue.ts";
import { FINISHED_JOBS_CHANNEL_NAME, FinishedJobsChannelResolver, FinishedJobsReporter, saveFinishedJobsChannelId, type FinishedJobsTarget } from "./board/finishedjobs.ts";
import type { FmCard } from "./board/masterqueue-types.ts";
import { forwardMasterQueueMessage, shouldForwardMasterQueueMessage } from "./board/master-queue-forward.ts";
import { OwnerPromptsStore, shouldRecordOwnerPrompt, type OwnerPromptOrigin, type RecordOwnerPromptInput } from "./board/ownerprompts.ts";
import { cancelQueuedJob } from "./jobs/cancel.ts";
import { clearPause, HELD_FILE, holdAlert, parseDuration, pauseLine, pauseTransition, readPause, restoreHeld, resumeDigest, setPause, takeHeld } from "./ops/alertpause.ts";
import * as pauseall from "./ops/pauseall.ts";
import { bypassesPause, MAINT_BIN, MAINT_PREFIX, maintButton, maintLine, readMaintPause, showMaintButton } from "./ops/maintpause.ts";
import { AUTOGRIND_PREFIX, autogrindButton, autogrindLine, readAutogrind, setAutogrind } from "./board/autogrind.ts";
import { decisionsFetch, ompAnthropicKey, ompToken } from "./router/claudejudge.ts";
import { summarizeRouted } from "./router/routedsummary.ts";
import { botAsked, cachedKey, CALL_SYSTEM, decideRoute, DEFAULT_ACK, extractThinkingFlag, SentenceChunker, type LightResult, fastSettingsFrom, isLightMessageText, KeyGate, lightArgs, lightCommand, lightFiles, lightFinal, LightLog, lightModelLabel, lightPrompt, lightRender, promptEffort, REF_RE, resolveEffortArgs, routerSkipReason, runLight, Settle, speakEarlyBlock, StreamEditor, warmLightArgs, type ContextLine, type FastRouterSettings, type LightPaths } from "./router/fastroute.ts";
import { WarmLight } from "./router/warmlight.ts";
import { canRouteFirstmateMessage, collectAskRouteRefs, ensureStackMemory, firstmateNoWorkPreamble, forcedStack, GENERAL, jevJudge, privateText, routerConfig, shouldKeepReplyInFirstmate, stackMemoryFile, stackPreamble, stripSyntheticAskHeader, type AskRouteMeta, type RouteDecision, type StackDef } from "./router/router.ts";
import { autoRotateThreshold, isContinuationText, planSessionRotation, recordSessionRotation } from "./jobs/sessionrotate.ts";
import { jevJobJudge, JOBROUTE_PREFIX, jobRouteClickAllowed, jobRouteId, matchExactCardJob, matchJob, openJobs, parseJobRouteId, type JobMatch, type OpenJob } from "./jobs/jobmatch.ts";
import { pageButtons, readCards } from "./board/masterqueue.ts";
import { renderStackSubQueue, STACK_SUBQUEUE_INSPECT_SELECT_PREFIX, STACK_SUBQUEUE_STOP_SELECT_PREFIX, type StackJobLive, type StackSubQueueControls } from "./board/stackqueue.ts";
import { formatJobInspect, JOB_INSPECT_PREFIX, jobInspectId, parseJobInspectId } from "./jobs/jobinspect.ts";
import { loadFeed } from "./jobs/runfeed.ts";
import { COLLAPSED_META, isMasterToggleId, parseMasterToggle, type MasterButtonDef, type MasterToggleMeta, type ToggleSection } from "./board/runningcollapse.ts";
import { parseStatusAction, renderStatusReply, STATUS_RUN_PREFIX } from "./mirror/statusreply.ts";
import { type CardChannel, type CardMsg, moveCard, StatusKeeper, isWorkingCard } from "./mirror/statuskeeper.ts";
let statusKeeper: StatusKeeper | undefined;
import { STACKS_FILE } from "./router/stackcatalog.ts";
import { boatWorkerPidForPane, cardIdFromLedger, PANE_STOP_PREFIX, paneStopId, parsePaneStopId, sandboxIdFromLedger, stopPane, type BoatStopper } from "./mirror/panestop.ts";
import { findRouteNote, StackRouter, stackRouterFiles, stackSessionKey } from "./router/stackroute.ts";
import { parseSpokenNumbers, spokenIntent } from "./voice/spoken.ts";
import { VoiceChat } from "./voice/voicechat.ts";
import { resolveChannel, SANDBOX_HTTP_PORT, startHttp, type PostResult, type SessionDecision } from "./http.ts";
import { claimsMissingMenu, earlierExtras, newestSessionFile, ownerFirstAnswer, runAnswers } from "./format/earlier.ts";
import { isPooledProvider } from "./core/model-resolver.ts";
import { StatusReactions } from "./channels/reactions.ts";
import { dropCardCommands } from "./board/dropcards.ts";
import { defaultSecretDropListen, type Drop, SECRET_DROP_PATH, SecretDrops, SecretPickups, startSecretDropServer } from "./security/secretdrop.ts";
import { addSecretForm, deleteLeftoverSecretForms, readSecretForms, removeSecretForm } from "./security/secretforms.ts";
import { AuthDropPosters, authDropNoteLine, authDropsAskTarget, authDropTarget, authDropTurnText, maskCodes, relayWithFallback } from "./security/authdrops.ts";
import { Triage, triagePrompt, type Incident } from "./ops/triage.ts";
import { defaultModel, hasSession, isolatedTag, modelArgs, sessionDir, onApprovalRequest, qwenSessionKey, refreshDiscovery, resetSession, runHeartbeat, runModel, runOmp, storedModel, stopRun, waitSessionFreeOrCancel, type RunResult, type RunTarget } from "./jobs/omp.ts";
import { HEARTBEAT_MS, lastActivity } from "./jobs/heartbeat.ts";
import { knownSecretValues, refreshSecretValues } from "./security/secrets.ts";
import { emptyAnswerFallback, emptyAnswerPlan, type OutMsg, prepareCopy, prepareOutbound } from "./format/outbound.ts";
import { ACCOUNT_RE, findTables, MAX_TABLES, renderTables, splitImages, TABLES_DEADLINE_MS, tableLineCount } from "./format/tablerender.ts";
import { replayAllowed, takeReplays } from "./jobs/replay.ts";
import { chartLineCount, MAX_CHARTS, orderImages, renderCharts } from "./format/chartrender.ts";
import { ctxOfFile, ctxSuffix, newestSession, windowOf } from "./jobs/ctxmeter.ts";
import { BaselineWatch, baselineLine } from "./jobs/compactbase.ts";
import { attachTail, buildTail, isTradingChannel, lastThinking, modelWithThinking } from "./format/replytail.ts";
import { linkTickers } from "./format/tickerlinks.ts";
import { alertListenRoute, alertReplyContext, messageText, quoteReplyBlock, messageProvenance, route, speakerId, threadName, turnSource, timeLimitContinue, unrestrictedRoute, watchdogContinue } from "./security/policy.ts";
import { ASK_BLOCK_RULE, buildPrompt, setOwnerInVoiceProbe, type PromptInput } from "./providers/preamble.ts";
import { isAfter, PaneJobQueue, QUEUED_NOTE, STEERING_NOTE } from "./jobs/jobqueue.ts";
import { BOUNCE_COOLDOWN_MS, BOUNCE_DELIVERED, BOUNCE_NOTE, bounceNotice, bounceRoute, fallbackMenu, gateOwnerQuestion, isRepeatQuestion, recordAsked, dropPending, PICTURE_DELIVERED, pictureBounceRoute, pictureNote, pictureNotice, type AskedQuestion } from "./ask/askgate.ts";
import { ARCHIVE_IDS, DETACHED_CHANNEL_IDS, HOSTS, Mirror, boatWorkerModels, boatWorkerPanes, oneLine, rejectLongChannelCreate, runServerSweep, sh, sideSessionKey, type MirrorEntry, type WaitHandler } from "./mirror/mirror.ts";
import { choicesFor, closedCard, PaneInjector, QR_MODAL_PREFIX, QR_PREFIX, redactTerminal, SB_PREFIX, SCROLLBACK_LINES, scrollbackMessages, shellQuote, waitCard, MAX_TEXT, type Choice, type InjectTarget, type PaneWait } from "./jobs/quickreply.ts";
import { redactKnownSecrets } from "./security/secrets.ts";
import { MAX_CONTINUES, STALL_MS, type WatchAction } from "./jobs/stall.ts";
import { JobQueue, jobPreview } from "./jobs/queue.ts";
import { loadQueueState, restorePlan, saveQueueState, SavedQueue, type SavedJob } from "./board/queuestate.ts";
import { jobReaction } from "./jobs/jobstate.ts";
import { redact } from "./security/redact.ts";
import { AUTO_BURST, type BurndownCard, burndownLine, classifyDecision, classifySet, decidedLine, DELEGATE_NOTE, digestDue, digestText, questionKey, setApprovalIdCheck } from "./ask/decider.ts";
import { DecisionLog, type DecisionEntry } from "./ask/decisionlog.ts";
import { noteIsLate, showWorking } from "./jobs/working.ts";
import { rigReport, type StatKind } from "./ops/rigstats.ts";
import { usageReportMessage } from "./providers/usage.ts";
import { saveUsageChannelId, USAGE_CHANNEL_NAME, USAGE_TICK_MS, UsageChannel } from "./providers/usagechannel.ts";
import { BILLING_REMINDERS_CHANNEL_ID, checkDueBillingReminders, loadBillingConfig, markBillingRemindersSent } from "./providers/billing.ts";
import { pickDeletions, routeFirstmate as routeFirstmateSide, type SweepMsg } from "./channels/declutter.ts";
import { setRgb } from "./ops/rgb.ts";
import { markRestarted, pendingLine, pendingRestart, recordPendingBoard, takePendingBoards } from "./jobs/pending.ts";
import { maskedLabelText } from "./format/links.ts";
import { allItemIds, dashboardLine, hasChannelLink, resolvedCardId, stripTokens } from "./board/dashlink.ts";
import { cardJobTokens, discordErrorCode, JobStartTracker, resolveCardJobChannel, shouldTrackStartMessage, type JobStartMessageLike } from "./board/jobstart.ts";
import { parseTagAsk, tagReplyFromDisk } from "./board/tagquery.ts";
import { ASK_AGAIN_PREFIX, ASK_CANCEL_PREFIX, ASK_DELETE_PREFIX, askRows, AUTODEC_PREFIX, formatCustomAnswer, hasLiveButtons, isDenyPick, pickedLine, pickedUpdate, withNote } from "./ask/askrows.ts";
import { handleDenyPress } from "./ask/denybutton.ts";
import { stopCardById, stopCardsForPane } from "./mirror/stopsync.ts";
import {
  createBoatStopper,
  handleJobInspect as handleJobInspectImpl,
  handlePaneStop as handlePaneStopImpl,
  handleScrollback as handleScrollbackImpl,
  readPaneLines as readPaneLinesImpl,
} from "./main/pane-inspect.ts";
import {
  CARD_DESTROY_NO_PREFIX,
  CARD_DESTROY_OK_PREFIX,
  CARD_DESTROY_PREFIX,
  cardDestroyRow,
  handleCardDestroyButton as handleCardDestroyButtonImpl,
  handleRetryButton as handleRetryButtonImpl,
  handleStopButton as handleStopButtonImpl,
  runFmDestroy as runFmDestroyImpl,
} from "./main/card-actions.ts";
import { createCardAskHandler } from "./main/card-ask.ts";
import {
  createPickupEditQueue,
  finishDropMessage as finishDropMessageImpl,
  finishPickupMessage as finishPickupMessageImpl,
  formatPostResult,
  updatePickupCopiedMessage as updatePickupCopiedMessageImpl,
  type CopiedPickupRef,
  type PickupMessageRef,
} from "./main/pickup-messages.ts";
import {
  BOARD_RULE,
  BOARD_SUB,
  buildStackLiveMap as buildStackLiveMapImpl,
  buildSubQueueRows,
  collectChannelGuideTargets,
  findNewestNonGuide,
  fitBoardSections,
  isQueueBoardText,
  isRunningBoardHeader,
  runningBoardHeader,
  selectQueueBoardHeader,
  stripBoardAges,
  toActionRows,
} from "./main/board-helpers.ts";
import { answeredBlockedRefs, answeredCardRefs, blockedReceipts, clearCancelledCards as clearCancelledTrackerCards, FM_BIN, ITEMS_FILE, markQueued, messageIdOf, parseCards, QUEUED_BY, responseRefs, setAnswerSource, setAppliedSink, setCardSource, setOpenMenuSource, setRefExpander } from "./board/queued.ts";
import type { Actor } from "xstate";
import type { mirrorPaneMachine } from "./machines/mirror-pane.machine.ts";
import { isTestRuntime, turboHub, turboLog, turboWarn, type TurboLogLevel } from "./core/turbo-log.ts";
import { refreshSecretValues as refreshCoreSecrets } from "./core/redact.ts";
import { botMachines, getBotRegistry } from "./runtime/bot-machines.ts";
import { hasFirstmateActiveJobs, selectHardPauseTargets, selectYieldableJobs } from "./runtime/pause-yield.ts";
import { finalizeStatusChrome, finalizeStatusChromeBatch, type ChromeOutcome } from "./runtime/working-chrome.ts";
import { countPriorAutoDecisions, evaluateAutoRepeat } from "./runtime/auto-decider-runtime.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveBuildCommit } from "./ops/buildrev.ts";
const REPO_DIR = resolve(import.meta.dir, "..");
/**
 * Card ux-live-proof-reply / host-code-ci-gate: the running build for "live at <commit> since <time>" (GET /health → live).
 * Reads OMP_BOT_COMMIT, then INSTALLED_FROM (archived release), then git rev-parse HEAD. Read once at start.
 */
const LIVE_BUILD = (() => {
  const commit = resolveBuildCommit(REPO_DIR, process.env.OMP_BOT_COMMIT ?? "");
  return { commit, since: new Date().toISOString() };
})();
const execFileAsync = promisify(execFile);
import { autoRetryDelay, classifyFailure, failureText, RetryLedger } from "./jobs/failcause.ts";
import { backLink, excerpt, logExcerpt, HANDOFF_MENU_NAME, HANDOFF_PREFIX, handoffCard, handoffPrompt, sourceLogs } from "./jobs/handoff.ts";
import { autoCheckQuietMs, CHECK_PREFIX, childProcs, formatCheck, waitReason } from "./jobs/diagnose.ts";
import { CARD_ID_RE, defaultShortcutListen, SHORTCUT_PATH, shortcutConfigured, startShortcutServer, type CardDestroyResult } from "./security/shortcut.ts";
import {
  reportServeBindState,
  runTailscaleServeStartupCheck,
  serveEndpointLabel,
  toServeHealthSummary,
  type ExpectedServeMount,
  type ServeHealthSummary,
} from "./ops/tailscale-serve.ts";
import * as rig from "./ops/rigcmds.ts";
import { isPlanAnswer, PHASE1, PHASE2, PHASE3, PREFIX as SESSION_PREFIX, SessionCommands, type SessionCtx } from "./jobs/sessioncmds.ts";
import * as automations from "./ops/automations.ts";
import * as models from "./providers/models.ts";
import { LimitWatch, TICK_MS as LIMIT_TICK_MS } from "./providers/limitwatch.ts";
import { shortAge } from "./providers/shortage.ts";
import { postCopy, type CopyCheck, type Extras, type SourceFile } from "./format/copypost.ts";
import { deleteOldStackCopy, FmCleaner, Ledger, linksMessage, localPromptTitle, reconcileStaleRouteNotes, routedNeedingTitle, routedTitle, writeDeletedPage, type CardRef, type Entry as FmEntry } from "./channels/fmclean.ts";
import { buttonIds, inertButtons, systemNoteKind } from "./channels/fmsystem.ts";
import { rateLimitLine, rateLimitUntil, RateLimited } from "./providers/ratelimit.ts";

function loadToken(): string {
  const env = readFileSync(BOT_ENV_FILE, "utf8");
  const m = env.match(/^\s*DISCORD_BOT_TOKEN\s*=\s*["']?([^"'\s]+)["']?\s*$/m);
  if (!m) throw new Error(`DISCORD_BOT_TOKEN missing in ${BOT_ENV_FILE}`);
  return m[1]!;
}

// Configure Turbo Console Logger disk sink (0600 rotating NDJSON) and core secret redactor before any bot logs emit.
if (process.env.OMP_BOT_LOG_DISK !== "0" && !isTestRuntime()) {
  turboHub.configure({
    diskPath: process.env.OMP_BOT_LOG_FILE ?? join(STATE_DIR, "bot-turbo.ndjson"),
  });
}

let loadedBotToken: string | null = null;
function syncCoreSecrets(extra: string[] = []): void {
  try {
    const seeded = [...knownSecretValues(), ...(loadedBotToken ? [loadedBotToken] : []), ...extra].filter(Boolean);
    refreshCoreSecrets(seeded);
  } catch {
    // Never let secret refresh block startup or runtime loops.
  }
}
try {
  loadedBotToken = loadToken();
} catch {
  // Token load error is surfaced later at client.login().
}
syncCoreSecrets();

export function inferLogLevel(msg: string): TurboLogLevel {
  // Expected upstream 429 / quota warm-up deferrals are warnings, not bot errors.
  if (/\b(429|rate[_ -]?limit(?:_error)?)\b/i.test(msg) && !/\b(fatal|crash|unhandled)\b/i.test(msg)) return "WARN";
  // Strip zero-count failure/error summaries (e.g. "failed 0", "errors: []") before matching ERROR tokens.
  const scrubbed = msg
    .replace(/\b(?:failed|errors?)\s*[:=]?\s*(?:0\b|\[\])/gi, "")
    .replace(/\b0\s+(?:failed|errors?)\b/gi, "");
  if (/\b(error|failed|fatal|crash|exception)\b/i.test(scrubbed)) return "ERROR";
  if (/\b(warn|timeout|timed out|stale|rate[- ]?limit|escalat|refus|blocked)\b/i.test(scrubbed)) return "WARN";
  return "INFO";
}

const log = (...a: unknown[]) => {
  const text = a.map((x) => (typeof x === "string" ? x : x instanceof Error ? x.message : String(x))).join(" ");
  console.log(new Date().toISOString(), ...a);
  turboHub.emit({
    file: "src/main.ts",
    fn: "log",
    level: inferLogLevel(text),
    label: "bot-log",
    varName: "msg",
    value: text,
    suppressConsole: true,
  });
};

/** Live XState v5 singleton orchestrator actor tracking global serviceMode (pause / drain / IBKR yield). */
const queueOrchestratorActor = botMachines.ensureQueueOrchestrator({
  allowlistedChannels: FIRSTMATE_CHANNEL_ID ? [FIRSTMATE_CHANNEL_ID] : [],
  ...(FIRSTMATE_CHANNEL_ID ? { firstmateChannelId: FIRSTMATE_CHANNEL_ID } : {}),
});

/** Live XState v5 RunTurn wrapper around runOmp(): always stops cleanly in finally. */
async function runOmpTracked(
  key: string,
  cwd: string,
  prompt: string,
  target: RunTarget,
  meta: { jobId?: string | number; modelSource?: string; requestedThinking?: string | null } = {},
): Promise<RunResult> {
  const actorId = `runTurn:${target.runId ?? target.channelId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
  const requestedModel = target.model ?? defaultModel() ?? null;
  const isoTag = isolatedTag(target.model);
  const actor = botMachines.spawnRunTurn(actorId, {
    input: {
      runId: target.runId ?? actorId,
      jobId: meta.jobId !== undefined ? String(meta.jobId) : "",
      channelId: target.channelId,
      sessionKey: key,
      requestedModel,
      requestedThinking: meta.requestedThinking ?? null,
      modelSource: meta.modelSource ?? (target.model ? "override" : "default"),
      isolationTag: isoTag,
    },
  });
  try {
    actor.send({ type: "START_TURN", runId: target.runId ?? actorId, channelId: target.channelId, sessionKey: key, isolationTag: isoTag });
    actor.send({ type: "MODEL_RESOLVED", requestedModel, requestedThinking: meta.requestedThinking ?? null, modelSource: meta.modelSource ?? (target.model ? "override" : "default") });
    actor.send({ type: "LOCK_ACQUIRED", sessionFile: target.resumeFile ?? null, startOffset: 0 });
    actor.send({ type: "SPAWNED", sessionFile: target.resumeFile ?? null, startOffset: 0 });
    const res = await runOmp(key, cwd, prompt, target);
    if (res.observedModel) actor.send({ type: "OBSERVE_MODEL", model: res.observedModel });
    if (res.observedThinking) actor.send({ type: "OBSERVE_THINKING", thinking: res.observedThinking });
    if (res.fallbackEvents?.length) {
      for (const fb of res.fallbackEvents) {
        actor.send({ type: "FALLBACK_DETECTED", fromModel: fb.from, toModel: fb.to, reason: fb.reason });
      }
    }
    if (res.toolCalls && res.toolCalls > 0) actor.send({ type: "TOOL_CALL", toolName: `x${res.toolCalls}` });
    if (res.cancelled) {
      actor.send({ type: "CANCEL" });
    } else if (res.idle) {
      actor.send({ type: "IDLE_TIMEOUT" });
    } else if (res.timedOut) {
      actor.send({ type: "HARD_TIMEOUT" });
    } else {
      actor.send({ type: "PROCESS_EXIT", exitCode: res.code ?? (res.ok ? 0 : 1), observedModel: res.observedModel ?? res.model ?? null, observedThinking: res.observedThinking ?? res.thinking ?? null });
      actor.send({ type: "FINAL_OBSERVED", observedModel: res.observedModel ?? res.model ?? null, observedThinking: res.observedThinking ?? res.thinking ?? null });
      if (res.ok) {
        actor.send({ type: "DELIVERED" });
      } else {
        actor.send({ type: "DELIVERY_FAILED", error: res.stderrTail.slice(-200) || `exit ${String(res.code ?? "null")}` });
      }
    }
    return res;
  } catch (err) {
    actor.send({ type: "PROCESS_ERROR", error: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    actor.stop();
  }
}

/** Live XState v5 CardLifecycle tracker for card answer/cancel transitions (bounded via MachineRegistry eviction). */
function trackCardLifecycle(cardIds: readonly string[], action: "answer" | "cancel"): void {
  for (const cardId of cardIds) {
    if (!cardId) continue;
    const actor = botMachines.spawnCardLifecycle(`card:${cardId}:${Date.now().toString(36)}`, {
      input: { cardId, hasOpenMenu: true, hasAction: false, jobPaneLive: false },
    });
    try {
      actor.send({ type: "PLAN" });
      actor.send({ type: "WAIT_ON_OWNER", hasOpenMenu: true, hasAction: false });
      if (action === "answer") actor.send({ type: "ANSWER_MENU", jobPaneLive: false });
      else actor.send({ type: "CANCEL_MENU" });
    } finally {
      actor.stop();
    }
  }
}

/** Live XState v5 MirrorPane actor helper for mirrored pane activity. */
function trackMirrorPane(paneId: string, channelId: string, phase: "busy" | "queued" | "idle" | "promote" | "archive"): void {
  const actorId = `mirrorPane:${paneId}`;
  let actor = botMachines.getActor(actorId) as Actor<typeof mirrorPaneMachine> | undefined;
  if (phase === "archive") {
    if (actor) {
      actor.send({ type: "ARCHIVE" });
      botMachines.stopActor(actorId);
    }
    return;
  }
  if (phase === "idle") {
    if (actor) {
      if (actor.getSnapshot().matches({ active: { deliveryLifecycle: "busy" } })) {
        actor.send({ type: "PANE_IDLE" });
      }
      botMachines.stopActor(actorId);
    }
    return;
  }
  let justSpawned = false;
  if (!actor) {
    actor = botMachines.spawnMirrorPane(actorId, {
      input: { paneId, promotedChannelId: channelId },
    });
    actor.send({ type: "BIND_THREAD", paneId, threadId: channelId });
    actor.send({ type: "PROMOTE", channelId });
    justSpawned = true;
  }
  const snap = actor.getSnapshot();
  if (!justSpawned && snap.matches({ active: { channelBinding: "promotedChannel" } })) {
    if (snap.context.promotedChannelId !== channelId) {
      actor.send({ type: "RECREATE_CHANNEL", channelId });
    }
  } else if (phase === "promote" && !justSpawned) {
    actor.send({ type: "PROMOTE", channelId });
  }
  if (phase === "busy") {
    if (actor.getSnapshot().matches({ active: { deliveryLifecycle: "idle" } })) {
      actor.send({ type: "PANE_BUSY" });
    }
  } else if (phase === "queued") {
    if (actor.getSnapshot().matches({ active: { deliveryLifecycle: "idle" } })) {
      actor.send({ type: "PANE_BUSY" });
    }
    if (actor.getSnapshot().matches({ active: { deliveryLifecycle: "busy" } })) {
      actor.send({ type: "QUEUE_PROMPT", promptId: `${paneId}:${Date.now()}` });
    }
  }
}

/**
 * Plan P1 + card sma-bot-lost-turns: every owner job in the queue (waiting or running) is saved to disk; after a
 * restart waiting jobs are queued again and running jobs run again once (src/queuestate.ts).
 */
const savedAtStart = loadQueueState(STATE_DIR);
// Card omp-pause-button: while omp-maintenance's paused.json exists no queued job starts (running jobs finish).
const queue = new JobQueue<RunResult>(MAX_CONCURRENT, { startId: savedAtStart.nextId, paused: () => readMaintPause() !== null });
const savedJobs = new SavedQueue(savedAtStart.jobs);
/** Set on SIGTERM/SIGINT (shutdown): queue.json is frozen and runs that end now post nothing; they run again after the start. */
let shuttingDown = false;
function saveQueue(): void {
  const st = queue.status();
  saveQueueState(STATE_DIR, savedJobs.state(queue.peekNextId(), [...st.running, ...st.queued]));
}
/**
 * Card router-judge-402 (owner 2026-11-10): the three JEV decisions judges (stack router, job match, menu answer
 * match) answer with Claude Haiku on OMP's subscription credential; OpenRouter stays the backup (src/claudejudge.ts).
 * One shared instance, so a Claude or OpenRouter outage backs off once for all three.
 */
const judgeFetch = decisionsFetch({ claudeKeyFn: ompAnthropicKey(OMP_BIN), log: (s) => log(s) });
/** OpenRouter (backup only): a missing key never blocks the Claude judge. */
const openRouterKey = ompToken(OMP_BIN, "openrouter");

/**
 * Card jev-fast-router (owner plan 2026-11-10): casual owner messages get a streamed light reply (src/fastroute.ts);
 * the router uses the same judge route as above (judgeFetch). Everything else runs today's path in handle().
 */
const fastSettings: FastRouterSettings = fastSettingsFrom(CONFIG.fastRouter);
/** Card discord-prompt-effort-keyword: sessions whose last turn ran at a prompt-asked level (the next turn resets it). */
const askedEffortSessions = new Set<string>();
const settle = new Settle<Message>();
const lightLog = new LightLog();
let lightPaths: LightPaths | undefined;
let lightRunning = 0;
/** Light runs that could not start in a row (bwrap/omp missing); 3 = fast path off until restart. */
let lightSpawnFailures = 0;
const fastGates = new KeyGate();
/**
 * Places whose next message is the rest of an unfinished prompt that already went to today's path; true = that first
 * part was a call turn (its "One moment." covers the rest, review: never twice for one split sentence).
 */
const restOfPrompt = new Map<string, boolean>();
/** Places whose held (unfinished) prompt is a call turn: only those absorb a call utterance silently (review). */
const callHolds = new Set<string>();
/** Voice fronts started with the transcript (before stack routing), by call turn. */
const earlyFronts = new WeakMap<CallTurn, { front: LightRun; abort: AbortController }>();
/** OpenRouter key for the JEV backup, asked once per 10 min (the Claude-first judge needs none). */
const routerKey = cachedKey(ompToken(OMP_BIN, "openrouter", true)); // strict: a failed `omp token` is not cached as ""
/** JEV answer-shadow judge (caches non-empty OpenRouter keys 10 min, clears on 401/403; judgeFetch tries Claude Haiku first). */
const shadowJudge = createShadowJudge({ fetchFn: judgeFetch, keyFn: openRouterKey, log });
/** Per-run nudge cap (at most one continuation nudge per owner request; card answer-shadow-jev). */
const shadowNudgeCap = new ShadowNudgeCap();
/** Queued owner asks awaiting actual delivery into a live pane (keyed by owner messageId). */
const pendingPaneOwnerAsks = new Map<string, { channelId: string; askText: string; msgId: string; isVoice: boolean; isMenuPick: boolean; at: number }>();
/** Most recently DELIVERED owner ask per mirrored pane channel (consumed only after a reply strictly newer than afterId). */
const deliveredPaneOwnerAsk = new Map<string, { askText: string; msgId: string; afterId: string; isVoice: boolean; isMenuPick: boolean; at: number }>();
const PANE_ASK_TTL_MS = 2 * 3_600_000;
/** Light reply message ids (newest 500): their own small talk ("What's up?") is not a question for the agent. */
const lightIds = new Set<string>();
const noteLight = (m: Message | undefined) => {
  if (!m) return;
  lightIds.add(m.id);
  if (lightIds.size > 500) lightIds.delete(lightIds.values().next().value!);
};
/** Light runs at once (each is one short omp process); more go to today's queue. */
const LIGHT_MAX = 3;

/**
 * Card jev-voice-warm-front (owner 2026-11-11: voice calls faster, local and free): one resident light omp per system
 * prompt (the call's voice front, the typed light reply), started with the bot. First text 0.43-0.50 s instead of
 * 1.26-1.32 s for a new omp. A busy, starting or dead one is skipped: that run starts its own omp as before.
 */
function newWarm(name: string, system?: string): WarmLight {
  const paths = (lightPaths ??= lightFiles(join(STATE_DIR, "light")));
  return new WarmLight({
    name,
    ...(system ? { system } : {}),
    cmd: () => lightCommand({ ompBin: OMP_BIN, args: warmLightArgs({ model: fastSettings.lightModel, overlay: paths.overlay, ...(system ? { system } : {}) }), emptyMcp: paths.emptyMcp }),
    cwd: paths.work,
    log: (line) => log(line),
    warmup: "hi",
  });
}
const warmCall = newWarm("call", CALL_SYSTEM);
const warmText = newWarm("text");

/**
 * One light reply: in the warm process when it is free, else in its own omp (today's cold run). A warm run that
 * failed before any text (a stale login in the long-lived process, the process died) runs cold once and the warm
 * process is replaced (review: the cold run reads the login fresh each time).
 */
function startLight(warm: WarmLight, o: { prompt: string; onText: (text: string) => void; signal?: AbortSignal; keepAfterMarker?: boolean }): Promise<LightResult> {
  const run = { prompt: o.prompt, onText: o.onText, timeoutMs: fastSettings.lightTimeoutMs, ...(o.signal ? { signal: o.signal } : {}), ...(o.keepAfterMarker ? { keepAfterMarker: true } : {}) };
  const cold = () => {
    const paths = (lightPaths ??= lightFiles(join(STATE_DIR, "light")));
    // The lane's system prompt (review: a warm and a cold run of one lane never differ).
    const system = warm.system;
    const cmd = lightCommand({ ompBin: OMP_BIN, args: lightArgs({ model: fastSettings.lightModel, prompt: o.prompt, overlay: paths.overlay, ...(system ? { system } : {}) }), emptyMcp: paths.emptyMcp });
    return runLight({ cmd, cwd: paths.work, ...run });
  };
  const hot = fastSettings.warm ? warm.run(run) : null;
  if (!hot) return cold();
  return hot.then((r) => {
    const failedEarly = !r.ok && !r.escalate && r.firstTextMs === undefined && r.error !== "aborted" && r.error !== "light run timed out";
    if (!failedEarly || o.signal?.aborted || warm.state === "closed") return r;
    log(`fast: warm light failed before any text (${r.error ?? "?"}); this turn runs cold`);
    // An empty answer is about this prompt, not the process (review: no restart and warm-up call for it).
    if (r.error !== "no answer") warm.recycle(`a turn failed: ${r.error ?? "?"}`.slice(0, 200));
    return cold();
  });
}

/** Stacks with a running, queued or blocked card job on the last 📋 Master queue refresh (card ux-stable-threads-links). */
let boardBusyStacks = new Set<string>();
/** Channel Guide target IDs already synced or scheduled so catalog reloads schedule only newly added channels. */
const seenGuideTargets = new Set<string>();
/**
 * FIRSTMATE fan-out router (owner 2026-10-23, card fm-router; src/router.ts, src/stackroute.ts): owner messages
 * in the FIRSTMATE channel go to a domain stack thread (one serial queue + one OMP session per stack); stacks run
 * in parallel, at most `router.maxParallelStacks` at once (queue group "stack").
 */
const stackRouter = new StackRouter(routerConfig(CONFIG.router), {
  ...stackRouterFiles(STATE_DIR),
  itemsFile: process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json"),
  guildId: GUILD_ID,
  judge: jevJudge({ ompBin: OMP_BIN, fetchFn: judgeFetch, keyFn: openRouterKey }),
  log: (s) => log(s),
  catalogFile: STACKS_FILE,
  legacyStacks: CONFIG.router?.stacks ?? [],
  busy: (s) => boardBusyStacks.has(s),
  onThreadReady: (threadId) => {
    seenGuideTargets.add(threadId);
    if (client.isReady()) channelGuide.schedule(threadId);
  },
  onCatalogReload: () => {
    if (!client.isReady()) return;
    const targets = collectChannelGuideTargets(coreChannelIds(), stackRouter.tracker.threads, stackRouter.cfg.stacks);
    for (const id of targets) {
      if (seenGuideTargets.has(id)) continue;
      seenGuideTargets.add(id);
      channelGuide.schedule(id);
    }
  },
});
// Owner 2026-10-28: stacks added to the catalog (stack-add.ts, fm-spawn auto-create) route without a restart.
setInterval(() => stackRouter.refresh(), 10_000);
// Owner 2026-11-07 (card heal-failed-finished): stack threads under FIRSTMATE follow their stack's current emoji
// (on start and every 10 min, so an emoji change in the catalog renames them too; only off names are edited).
const renameStackThreads = (): void => {
  if (!FIRSTMATE_CHANNEL_ID) return;
  void privateChannel(FIRSTMATE_CHANNEL_ID)
    .then((ch) => (ch && "threads" in ch ? stackRouter.renameThreads(ch as Parameters<StackRouter["renameThreads"]>[0]) : undefined))
    .catch((e: Error) => log(`router: rename threads failed: ${e.message}`));
};
setInterval(renameStackThreads, 10 * 60_000);
queue.groupLimits = { stack: stackRouter.cfg.maxParallelStacks };
/** Stack name per queue job (board rows: `→ stack: <name>`). */
const jobStacks = new Map<number, string>();
/** Card stack-coverage: fallback stack (channel name/keywords/general) per job, read by the Master queue only. */
const jobStacksFallback = new Map<number, string>();
queue.onChange = () => {
  saveQueue();
  masterQueue?.onQueueChange();
  const st = queue.status();
  stackRouter.sync(st.running.map((j) => j.id), st.queued.map((j) => j.id));
  const live = new Set([...st.running, ...st.queued].map((j) => j.id));
  for (const id of jobStacks.keys()) if (!live.has(id) && !stackRouter.tracker.get(String(id))) jobStacks.delete(id);
  for (const id of jobStacksFallback.keys()) if (!live.has(id)) jobStacksFallback.delete(id);
};
stackRouter.tracker.onChange = () => {
  if (FIRSTMATE_CHANNEL_ID && queueBoards.has(FIRSTMATE_CHANNEL_ID)) void editBoard(FIRSTMATE_CHANNEL_ID, "");
};
/** Drain default: the restart waiter renews it every 10 s, so a lost waiter cannot stop the queue for long. */
const DRAIN_TTL_DEFAULT_MS = 120_000;
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessageReactions, // needs-you: an owner reaction marks alerts as seen
  ],
  partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  // Owner 2026-10-24: a channel create rate-limited for hours fails at once instead of stalling the mirror sync.
  rest: { rejectOnRateLimit: rejectLongChannelCreate },
});
guardRest(client.rest as never, FIRSTMATE_CHANNEL_ID, (s) => log(s));

/**
 * Owner 2026-10-26 (no-unknown-channel): `<#id>` only for channels/threads the bot can see. A cache miss shows the
 * plain-text fallback now and starts one background fetch, so the next board refresh can link it if it exists.
 */
const mentionFetching = new Set<string>();
const mentionGone = new Set<string>();
setMentionCheck((id) => {
  if (!client.isReady()) return false;
  const ch = client.channels.cache.get(id);
  if (ch) return mentionable(ch); // archived thread: plain text (Discord shows "#unknown"), no refetch loop
  if (!mentionGone.has(id) && !mentionFetching.has(id)) {
    mentionFetching.add(id);
    client.channels.fetch(id).then((c) => { if (!c) mentionGone.add(id); }).catch(() => mentionGone.add(id)).finally(() => mentionFetching.delete(id));
  }
  return false;
});
client.on(Events.ChannelDelete, (c) => { mentionGone.add(c.id); });
client.on(Events.ThreadDelete, (t) => { mentionGone.add(t.id); });

const NO_PINGS = { allowedMentions: { parse: [] as never[], repliedUser: false } }; // owner 2026-10-16: replies must not ping either (Working… pinged the iPad)
/** Owner 2026-10-15: only full answers notify. Status/progress posts are Discord silent messages. */
const QUIET = { ...NO_PINGS, flags: MessageFlags.SuppressNotifications as const };
const mirror = new Mirror(client);
// Card discord-queue-for-job: owner messages for a busy job pane wait here until the pane is idle.
/** Card link-audit-followups: per channel, the last mirrored terminal reply message (the job queue's "reply" link). */
const terminalReplies = new Map<string, { id: string; url: string }>();
// Pause state files (pause-all, IBKR yield, test pause); declared here so the pane job queue can read them.
const PAUSE_STATE = join(STATE_DIR, "pause-all.json");
const YIELD_STATE = join(STATE_DIR, "ibkr-yield.json");
const PAUSE_TEST_STATE = join(STATE_DIR, "pause-test.json");
const jobQueue = new PaneJobQueue({
  file: join(STATE_DIR, "job-queue.json"),
  herdr: async (args) => {
    const r = await sh(null, args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ").replace(/^/, "herdr "), 20_000);
    return { code: r.code, out: r.out.toString("utf8"), err: r.err.toString("utf8") };
  },
  readTail: (f) => {
    try {
      const b = readFileSync(f);
      return b.subarray(Math.max(0, b.length - 256 * 1024)).toString("utf8");
    } catch {
      return null;
    }
  },
  fileSize: (f) => {
    try {
      return statSync(f).size;
    } catch {
      return 0;
    }
  },
  jobLive: async (channelId) => (await mirror.decide(channelId, null, FIRSTMATE_CHANNEL_ID))?.mode === "busy",
  paneHealth: (channelId) => mirror.paneHealth(channelId),
  scheduleTick: (delayMs) => { setTimeout(() => void jobQueue.tick(), delayMs); },
  editNote: async (channelId, noteId, content) => {
    const ch = await mirror.channel(channelId);
    const m = await ch?.messages?.fetch(noteId).catch(() => null);
    await m?.edit({ content });
  },
  // Card link-audit-followups: link the job's own mirrored terminal reply (recorded in post below), never a guess at
  // the newest bot message (a notice or status card posted after it took the link before).
  latestAfter: async (channelId, afterId) => {
    const r = terminalReplies.get(channelId);
    return r && isAfter(r.id, afterId) ? r.url : null;
  },
  runNormally: async (it) => {
    pendingPaneOwnerAsks.delete(it.messageId);
    const cur = deliveredPaneOwnerAsk.get(it.channelId);
    if (cur?.msgId === it.messageId) deliveredPaneOwnerAsk.delete(it.channelId);
    const pane = mirror.byChannel(it.channelId);
    if (pane) trackMirrorPane(pane.paneId, it.channelId, pane.archived ? "archive" : "idle");
    const ch = await mirror.channel(it.channelId);
    const m = await ch?.messages?.fetch(it.messageId).catch(() => null);
    // The owner sent this for a job that has ended: it is a live owner message (runs during a pause).
    if (m) await handle(m, { authorId: OWNER_ID, text: it.text, restored: true, live: true });
  },
  // Card ux-ask-or-bounce: the job ended before its bounce reached it; the owner still gets buttons.
  // Card answer-shadow-jev: an undelivered shadow nudge moves the card to partial "needs check".
  botUndelivered: async (it) => {
    const pane = mirror.byChannel(it.channelId);
    if (pane) trackMirrorPane(pane.paneId, it.channelId, pane.archived ? "archive" : "idle");
    if (it.kind === "shadow") {
      if (it.shadowLine) {
        await recordShadowCard({ paneId: pane?.paneId, tab: pane?.tab, note: it.shadowLine, markNeedsCheck: true, log });
      }
      return;
    }
    const ch = it.question ? await mirror.channel(it.channelId) : null;
    if (ch && it.question) await sendText(ch, fallbackMenu(it.question));
  },
  onOwnerDelivered: ({ channelId, messageIds, afterId }) => {
    const matched = messageIds.map((mid) => pendingPaneOwnerAsks.get(mid)).filter((x): x is NonNullable<typeof x> => Boolean(x));
    for (const mid of messageIds) pendingPaneOwnerAsks.delete(mid);
    if (!matched.length) return;
    const lastAsk = matched.at(-1)!;
    if (deliveredPaneOwnerAsk.size >= 200) {
      const oldest = deliveredPaneOwnerAsk.keys().next().value;
      if (oldest !== undefined) deliveredPaneOwnerAsk.delete(oldest);
    }
    deliveredPaneOwnerAsk.set(channelId, {
      askText: matched.map((x) => x.askText).join("\n"),
      msgId: lastAsk.msgId,
      afterId,
      isVoice: matched.every((x) => x.isVoice),
      isMenuPick: matched.every((x) => x.isMenuPick),
      at: Date.now(),
    });
  },
  log,
  alert: async (text) => sendOpsAlert(text),
  // Card pane-queue-respects-pause: the maintenance pause, or a pause-all / IBKR-yield / test pause that lists this
  // pane (Esc'd `panes`, or idle `quiet` panes of a paused card).
  paused: (paneId) => pauseall.pausedFor(paneId, [PAUSE_STATE, YIELD_STATE, PAUSE_TEST_STATE], readMaintPause() !== null),
});
mirror.attachJobQueue(jobQueue);
/**
 * Owner alert pause (src/alertpause.ts): a new #omp-alerts message is held (alerts-held.jsonl) while paused.
 * Returns the pause end when held, else null. Every #omp-alerts sender goes through this.
 */
function alertHeld(channelId: string, text: string): { until: number } | null {
  if (channelId !== DEV_CHANNEL_ID) return null;
  const p = readPause();
  if (!p) return null;
  holdAlert(text);
  log(`alert held (paused until ${new Date(p.until).toISOString()}): ${text.slice(0, 80).replace(/\n/g, " ")}`);
  return { until: p.until };
}
// Card server-full-auto-drop (owner 2026-11-07): only the running bot sweeps for real (Mirror defaults to no sweeper).
mirror.serverSweep = (hold) => runServerSweep(hold);
/** One #omp-alerts line, held while alerts are paused; resolves true if sent or held, false on channel/send failure. */
async function sendOpsAlertConfirmed(text: string, quiet = false): Promise<boolean> {
  if (alertHeld(DEV_CHANNEL_ID, text)) return true;
  try {
    const ch = await privateChannel(DEV_CHANNEL_ID);
    if (!ch) {
      log(`#omp-alerts not available; alert not sent: ${text.slice(0, 80).replace(/\n/g, " ")}`);
      return false;
    }
    await ch.send({ content: text, allowedMentions: { parse: [] }, ...(quiet ? { flags: MessageFlags.SuppressNotifications as const } : {}) });
    return true;
  } catch (e) {
    log(`#omp-alerts send failed: ${(e as Error).message}`);
    return false;
  }
}
/** One #omp-alerts line, held while alerts are paused (mirror alerts, personal-feed drops). `quiet`: no notification. */
function sendOpsAlert(text: string, quiet = false): void {
  void sendOpsAlertConfirmed(text, quiet);
}
mirror.alert = (text) => sendOpsAlert(text);
/** Owner 2026-10-30 (card mirror-create-loop): a refused channel create is reported once in FIRSTMATE. */
mirror.alertFirstmate = FIRSTMATE_CHANNEL_ID
  ? (text) => { void privateChannel(FIRSTMATE_CHANNEL_ID).then(async (ch) => { await ch?.send({ content: text, allowedMentions: { parse: [] } }); }).catch(() => undefined); }
  : null;
/** Owner 2026-11-03 (card compact-baseline): one line in FIRSTMATE after each auto-compaction (src/compactbase.ts). */
if (FIRSTMATE_CHANNEL_ID) {
  const watch = new BaselineWatch(join(STATE_DIR, "compact-baseline.json"));
  const sending = new Set<string>();
  setInterval(() => {
    const file = newestSession(join(SESSIONS_DIR, FIRSTMATE_SESSION.key));
    if (!file) return;
    try {
      for (const b of watch.poll(file)) {
        if (sending.has(b.id)) continue;
        sending.add(b.id);
        const line = baselineLine(b, (b.model && windowOf(b.model)) || 1_000_000);
        void privateChannel(FIRSTMATE_CHANNEL_ID)
          .then(async (ch) => {
            if (!ch) throw new Error("FIRSTMATE channel not found");
            await ch.send({ content: line, allowedMentions: { parse: [] } });
            watch.done(b.id); // mark only after a successful post; a failed post is retried next minute
            log(`compact-baseline: posted ${b.id} ${line}`);
          })
          .catch((e) => log(`compact-baseline: post failed ${b.id}: ${(e as Error).message}`))
          .finally(() => sending.delete(b.id));
      }
    } catch (e) {
      log(`compact-baseline: ${(e as Error).message}`);
    }
  }, 60_000);
}
/** Plan P12: incident triage runs in #omp-alerts threads (src/triage.ts). */
const triage = new Triage(STATE_DIR);
// /models (owner 2026-10-19): per-channel model override, saved in the state dir.
const modelOverrides = new models.ModelOverrides(join(STATE_DIR, "model-overrides.json"));
const TRIAGE_CWD = join(homedir(), "Github");

/** Only the owner's private channels: the guild (incl. threads) or a DM with the owner. */
async function privateChannel(id: string): Promise<SendableChannels | null> {
  try {
    const ch = await client.channels.fetch(id);
    if (!ch?.isSendable()) return null;
    if ("guildId" in ch && ch.guildId === GUILD_ID) return ch;
    if (ch.type === ChannelType.DM && ch.recipientId === OWNER_ID) return ch;
  } catch {}
  return null;
}

const BTN_STYLE = { success: ButtonStyle.Success, secondary: ButtonStyle.Secondary, danger: ButtonStyle.Danger } as const;
function approvalRow(id: string, recommendDeny: boolean, disabled = false): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...approvalButtons(id, recommendDeny).map((b) => new ButtonBuilder().setCustomId(b.id).setStyle(BTN_STYLE[b.style]).setLabel(b.label).setDisabled(disabled)),
  );
}
/** Owner 2026-11-08: when the advice is "do not approve", the Deny button turns green and says so. */
async function recommendDeny(id: string, reason: string): Promise<"ok" | "unknown" | "closed" | "failed"> {
  const url = approvals.postedUrl(id);
  const m = url?.match(/channels\/\d+\/(\d+)\/(\d+)/);
  if (!m) return "unknown";
  if (!approvals.isPending(id)) return "closed"; // approved, denied, cancelled or expired: never bring the buttons back
  const ch = await client.channels.fetch(m[1]!).catch(() => null);
  if (!ch?.isTextBased()) return "failed";
  const msg = await ch.messages.fetch(m[2]!).catch(() => null);
  if (!msg) return "failed";
  if (!hasLiveButtons(msg) || !approvals.isPending(id)) return "closed"; // closed while we fetched (e.g. a Deny press)
  const note = `\n⛔ **Recommended: Deny** — ${reason}`.slice(0, 300);
  const ok = await msg.edit({ content: msg.content.includes("Recommended: Deny") ? msg.content : (msg.content + note).slice(0, 2000), components: [approvalRow(id, true)] }).then(() => true, () => false);
  log(`approval ${id}: recommend deny (${ok ? "ok" : "edit failed"})`);
  return ok ? "ok" : "failed";
}
const approvals = new Approvals({
  privateChannel,
  send: async (ch, text, links) => {
    const m = await sendText(ch, text, links);
    return m ? { id: m.id } : undefined;
  },
  sendApproval: async (ch, text, id) => {
    const out = prepareOutbound(text);
    const row = approvalRow(id, false);
    let url: string | undefined;
    for (const [i, m] of out.messages.entries()) {
      const last = i === out.messages.length - 1;
      const sent = await ch.send({ content: m.content, components: last ? [row] : [], ...NO_PINGS });
      if (last) url = sent.url;
    }
    const approvalLead = text.split("\n").find((l) => l.trim())?.trim() ?? "";
    ownerNtfy(`approval:${id}`, "approval", approvalLead ? `Approve ${id}\n\n- ${approvalLead}` : `Approve ${id}`, url, { log });

    return url;
  },
  onClosed: async (p, r) => {
    onOwnerStepChanged();
    if (r.status === "denied") return; // Deny button keeps DENIED_LINE + disabled rows; avoid racing its i.update()
    const ref = messageRef(p.url);
    if (!ref || !client.isReady()) return;
    const ch = await privateChannel(ref.channelId).catch(() => null);
    if (!ch || !("messages" in ch)) return;
    const msg = await ch.messages.fetch({ message: ref.messageId, force: true }).catch(() => null);
    if (!msg || !hasLiveButtons(msg) || msg.content.includes(DENIED_LINE)) return;
    await editReopening(
      ch.isThread() ? ch : {},
      () => msg.edit({ content: withLine(msg.content, JANITOR_LINES.approval), components: [] }),
      (m) => log(`approval ${p.id} close-edit: ${m}`),
    );
  },
  log,
});
// Card fm-12h-triage (review): "Approve <real approval id>?" is an owner security gate even when the id has no digit.
setApprovalIdCheck((id) => /^[a-z2-9]{8}$/.test(id) && ["pending", "claimed", "closed"].some((d) => existsSync(join(approvals.dir, d, `${id}.json`))));
onApprovalRequest((e) => approvals.onRequest(e));
const firstmate = new FirstmateSender({ log });

/**
 * Outbound: privacy filter + split. Paste blocks go out as their own messages (only the fenced
 * block) with "Send to FIRSTMATE" + "Open FIRSTMATE in HEELER". `links` go on the last message.
 */
/** 🔊 On-demand speech (owner 2026-10-31): answer text per message id, kept for the latest answers only. */
const SPEAK_PREFIX = "speak:";
const speakTexts = new Map<string, { text: string; name: string }>();
async function addSpeakButton(m: Message, text: string, name: string): Promise<void> {
  if (speakTexts.has(m.id)) return; // one 🔊 per message (sendText and its callers both offer it)
  speakTexts.set(m.id, { text, name });
  if (speakTexts.size > 500) speakTexts.delete(speakTexts.keys().next().value!);
  const rows = m.components.map((r) => ActionRowBuilder.from(r as never) as ActionRowBuilder<ButtonBuilder>);
  const btn = new ButtonBuilder().setCustomId(`${SPEAK_PREFIX}${m.id}`).setEmoji("🔊").setStyle(ButtonStyle.Secondary);
  const last = rows.at(-1);
  // A row with a select menu has room for nothing else; the button then gets its own row.
  const buttonsOnly = last?.components.every((c) => c.data.type === ComponentType.Button) ?? false;
  if (last && buttonsOnly && last.components.length < 5) last.addComponents(btn);
  else if (rows.length < 5) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(btn));
  else return;
  await m.edit({ components: rows }).catch((e) => (speakTexts.delete(m.id), log(`speak button: ${(e as Error).message}`)));
}
async function handleSpeakButton(i: ButtonInteraction): Promise<void> {
  const id = i.customId.slice(SPEAK_PREFIX.length);
  const saved = speakTexts.get(id) ?? { text: i.message.content, name: "answer.ogg" };
  await speakInPlace(i, saved, { synthesize, fileSize: (p) => statSync(p).size, log });
}
/**
 * Owner 2026-10-15: name the spoken reply after the request instead of "reply.ogg", e.g.
 * "rename-the-audio-file.ogg". Discord needs the .ogg extension to show its audio player.
 */
function audioName(prompt: string): string {
  const stop = new Set(["a", "an", "the", "is", "are", "to", "of", "and", "or", "for", "in", "on", "it", "that", "this", "can", "you", "we", "i", "me", "my", "please", "just", "so", "be", "do", "with", "there"]);
  const words = prompt.replace(/https?:\/\/\S+/g, " ").replace(/^\[[^\]]*\]\s*/, "").toLowerCase()
    .normalize("NFKD").replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w && !stop.has(w));
  let slug = "";
  for (const w of words) {
    if ((slug ? slug.length + 1 : 0) + w.length > 48) break;
    slug = slug ? `${slug}-${w}` : w;
    if (slug.split("-").length >= 6) break;
  }
  return `REPLY-${slug || "omp"}.ogg`;
}

/** Owner 2026-10-23 (Discord UX item 1): what a send posted, so /post can return ids and links. */
interface SendSink {
  messages: Message[];
  asks: { setId: string; questions: AskQuestion[]; menus: Message[] }[];
  /** Owner 2026-10-31 (card no-reask-answered): questions not posted because the owner already answered them. */
  already?: { question: string; answer: string[]; url: string }[];
  /** Card ux-one-menu-per-card: questions not posted because their menu (same card, maybe another channel) is still open. */
  stillOpen?: { question: string; url: string }[];
  /** Card reask-false-match-card: the /post body `card`, so the no-reask filter never answers it from another card's menu. */
  card?: string;
  /** Card autogrind-auto-decider: questions the bot answered itself (no menu), for the /post result. */
  decided?: { setId: string; id: string; question: string; choice: string; kind: "pick" | "delegate" | "owner"; url: string }[];
  /** Card answer-shadow-jev: the last answer-text message posted (distinct from menus, pointers, or overflow images). */
  lastText?: Message;
  /** Card dash-ask-discord-and-force-start-ux: owner-triggered dashboard ask bypasses answered-repeat suppression (after open-set dedupe). */
  allowReask?: boolean;
}

// Owner 2026-12-08 (card job-start-channel-link-done-emoji): track job start messages so missing job channels are
// backfilled once mirror.sync creates them and a 💯 reaction is added when the card completes.
const jobStarts = new JobStartTracker(join(STATE_DIR, "job-starts.json"));

async function runReopening<T>(
  ch: { setArchived?: (archived: boolean, reason?: string) => Promise<unknown> },
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (discordErrorCode(err) !== THREAD_ARCHIVED || !ch.setArchived) throw err;
    await ch.setArchived(false, "job start update");
    try {
      return await fn();
    } finally {
      await ch.setArchived(true, "job start update").catch(() => {});
    }
  }
}

async function fetchJobStartMessage(channelId: string, messageId: string): Promise<JobStartMessageLike | null> {
  const ch = await client.channels.fetch(channelId).catch((err) => {
    if (goneOrRetry(err) === "gone") return null;
    throw err;
  });
  if (!ch || !ch.isTextBased() || !("messages" in ch)) return null;
  const m = await ch.messages.fetch(messageId).catch((err) => {
    if (goneOrRetry(err) === "gone") return null;
    throw err;
  });
  if (!m) return null;
  const reopen = ch.isThread() ? ch : {};
  return {
    id: m.id,
    channelId: m.channelId,
    content: m.content ?? "",
    edit: (content: string) => runReopening(reopen, () => m.edit({ content, ...NO_PINGS })),
    react: (emoji: string) => runReopening(reopen, () => m.react(emoji)),
  };
}

async function syncJobStarts(): Promise<void> {
  if (!client.isReady() || !jobStarts.hasPending()) return;
  const r = await jobStarts.sync({
    cards: () => readCards(ITEMS_FILE),
    byJob: (t) => mirror.byJob(t)?.channelId,
    guildId: GUILD_ID,
    fetchMessage: fetchJobStartMessage,
    log,
  });
  if (r.linked || r.reacted || r.gone) log(`jobstart sync: linked=${r.linked} reacted=${r.reacted} gone=${r.gone}`);
}

const finishedJobsReporter = new FinishedJobsReporter(join(STATE_DIR, "finished-jobs-reported.json"));
async function syncFinishedJobs(): Promise<void> {
  if (!client.isReady()) return;
  const r = await finishedJobsReporter.sync({
    cards: () => readCards(ITEMS_FILE),
    getChannel: async () => {
      const id = await finishedJobsChannel.resolve();
      if (!id) return null;
      const ch = await client.channels.fetch(id).catch(() => null);
      return ch?.isSendable() ? (ch as unknown as FinishedJobsTarget) : null;
    },
    byJob: (t) => mirror.byJob(t, true)?.channelId,
    byCard: (cardId) => {
      const recs = jobStarts.records();
      for (let i = recs.length - 1; i >= 0; i--) {
        if (recs[i]?.cardId === cardId && recs[i]?.jobChannelId) return recs[i]!.jobChannelId;
      }
      return undefined;
    },
    stackInfo: (c) => {
      const name = (c.stack ?? "").trim().toLowerCase();
      const area = (c.area ?? "").trim().toLowerCase();
      const s = stackRouter.cfg.stacks.find((x) => (name && x.name === name) || (area && x.areas.some((a) => a.toLowerCase() === area)));
      return s ? { name: s.name, emoji: s.emoji } : name ? { name } : undefined;
    },
    dashboardUrl: CONFIG.dashboardUrl,
    quietFlags: MessageFlags.SuppressNotifications,
    onPosted: (chId) => channelGuide.schedule(chId),
    log,
  });
  if (r.posted) log(`finished jobs sync: posted=${r.posted}`);
}

async function sendText(target: SendableChannels, text: string, links?: LinkButton[], replyTo?: Message, voiceTurn = false, audio?: string, audioFile = "omp-reply.ogg", extraFiles: { path: string; name: string }[] = [], runStartMs?: number, runId?: string, attachFrom?: string[], model?: string, noDash = false, sink?: SendSink): Promise<Message | undefined> {
  const inFirstmate = target.id === FIRSTMATE_CHANNEL_ID;
  const outDeliveryId = `out:${target.id}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
  const outActor = botMachines.spawnOutboundDelivery(outDeliveryId, {
    input: { deliveryId: outDeliveryId, channelId: target.id, inFirstmate },
  });
  try {
  outActor.send({ type: "BEGIN_DELIVERY", deliveryId: outDeliveryId, channelId: target.id, inFirstmate });
  const ask = extractAsk(text);
  // Owner 2026-10-23: a broken ask block is never posted silently as raw JSON: the answer says why no menu came.
  if (ask.error) log(`ask block ignored: ${ask.error}`);
  text = ask.error ? `${ask.text}\n\n⚠️ The menu above could not be shown (${ask.error}). Reply in text.` : ask.text;
  // Owner 2026-10-18: the dashboard link opens the card the reply names, else the cards changed in this run.
  // Owner 2026-10-22: alert channels (/post) carry no dashboard link.
  // Owner 2026-12-08 (card job-start-channel-link-done-emoji): include clickable job channel link when the card has a live job channel.
  const rawText = text;
  const targetParentId = "isThread" in target && typeof target.isThread === "function" && target.isThread() ? target.parentId : null;
  const isMirroredJobCh = Boolean(mirror.resolve(target.id, targetParentId).entry);
  const stackThreadIds = new Set(Object.values(stackRouter.tracker.threads).filter(Boolean));
  const isFirstmateOrStack = inFirstmate || stackThreadIds.has(target.id);
  const explicitCardIds = allItemIds(rawText);
  const primaryCardId = resolvedCardId(rawText, runStartMs, runId, ITEMS_FILE);
  const cardsForStart = !noDash && (primaryCardId || explicitCardIds.length || sink?.card) ? (readCards(ITEMS_FILE) ?? []) : [];
  let jobChannelId: string | undefined;
  if (!noDash && primaryCardId && !isMirroredJobCh) {
    jobChannelId = resolveCardJobChannel(primaryCardId, cardsForStart, (t) => mirror.byJob(t)?.channelId, target.id);
    if (!jobChannelId && Date.now() >= mirror.createPausedUntil) {
      const primaryCard = cardsForStart.find((c) => c.id === primaryCardId);
      if (primaryCard && primaryCard.s === "running" && cardJobTokens(primaryCard.job).length > 0) {
        const { promise: syncTimeout, resolve: endSyncWait } = Promise.withResolvers<void>();
        const waitTimer = setTimeout(endSyncWait, 2_500);
        try {
          await Promise.race([mirror.sync().catch(() => {}), syncTimeout]);
        } finally {
          clearTimeout(waitTimer);
        }
        jobChannelId = resolveCardJobChannel(primaryCardId, cardsForStart, (t) => mirror.byJob(t)?.channelId, target.id);
      }
    }
  }
  const dashLine = noDash
    ? ""
    : dashboardLine(rawText, runStartMs, runId, ITEMS_FILE, {
        ...(jobChannelId ? { jobChannelId } : {}),
        guildId: GUILD_ID,
      });
  text = stripTokens(text);
  // Sandboxed pinned models attach only from their own work dir (owner 2026-10-19), even in trusted mode.
  const att = trusted() || attachFrom ? extractAttachments(text, undefined, undefined, attachFrom) : { text, files: [] as { path: string; name: string }[], notes: [] as string[] };
  att.files.push(...extraFiles.slice(0, Math.max(0, 10 - att.files.length)));
  // Owner 2026-10-21: tables become a PNG plus a web page (src/tablerender.ts); failures keep the text.
  // Owner 2026-10-21 (menu pick): trading channels get the same PNG + page as other channels; only text with account numbers stays image-only.
  // Owner 2026-11-03 (card discord-charts): ```chart / ```mermaid / ```flow blocks become PNGs; failures keep the text.
  const joined = [att.text, ...att.notes].filter(Boolean).join("\n\n");
  const t0 = Date.now();
  // Discord allows 10 files per message: leave room for tables, attachments and audio.
  const roomForCharts = Math.max(0, Math.min(MAX_CHARTS, 10 - att.files.length - (audio ? 1 : 0) - Math.min(findTables(joined).length, MAX_TABLES)));
  const charts = await renderCharts(joined, { log, max: roomForCharts });
  // Account check on the original text: chart blocks are gone from charts.text. One shared deadline.
  const tbl0 = await renderTables(charts.text, { log, accountData: ACCOUNT_RE.test(joined), deadlineMs: Math.max(1, TABLES_DEADLINE_MS - (Date.now() - t0)) });
  const tbl = { ...tbl0, files: orderImages(tbl0.text, tbl0.files, charts.files), tmpDirs: [...(tbl0.tmpDirs ?? []), ...charts.tmpDirs] };
  // Owner 2026-10-21: model + dashboard link form one bullet list after one blank line.
  const tailBlock = buildTail(model, dashLine || undefined);
  let followup: string | undefined;
  // Card empty-answer-fix: an answer that is only an ask block (or only files) posts no "(empty answer)" message.
  const plan = emptyAnswerPlan({ prose: tbl.text, files: att.files.length + tbl.files.length, audio: !!audio, links: (links ?? []).length });
  let posted = 0;
  const out = plan.blank && !plan.carrier ? { messages: [] as OutMsg[], hits: {} } : prepareOutbound(tbl.text);
  outActor.send({ type: "REDACTED" });
  const mediaCount = tbl.files.length + att.files.length + (audio ? 1 : 0);
  outActor.send(mediaCount > 0 ? { type: "MEDIA_READY", mediaAttachments: mediaCount } : { type: "SKIP_MEDIA" });
  outActor.send({ type: "CHUNKS_READY", totalChunks: Math.max(1, out.messages.length) });
  if (plan.carrier) for (const m of out.messages) if (m.content === "(empty answer)") m.content = "";
  if (Object.keys(out.hits).length) log(`redacted outbound: ${JSON.stringify(out.hits)}`);
  const tail = links ?? [];
  let lastText: Message | undefined; // last answer-text message: menus close and rebuild their rows, this one never
  let last: Message | undefined;
  let dashSent: Message | undefined;
  let tailSent: Message | undefined;
  const answerIds: string[] = []; // card needs-you-route-answered: menus remember the answer text they follow
  const tablePngs = [...tbl.files];
  for (const [i, m] of out.messages.entries()) {
    const files = m.file ? [new AttachmentBuilder(Buffer.from(m.file.data, "utf8"), { name: m.file.name })] : [];
    // Each table PNG rides on the message that holds its 📊 line; leftovers go on the last message.
    const pngCount = i === out.messages.length - 1 ? tablePngs.length : tableLineCount(m.content) + chartLineCount(m.content);
    // Card tables split into several images (owner 2026-11-03, card card-images-3); >10 images continue in a follow-up message.
    const imgs: { path: string; name: string }[] = tablePngs.splice(0, pngCount).flatMap((f: { path: string; name: string; parts?: { path: string; name: string }[] }) => (f.parts?.length ? f.parts : [f]));
    // Audio (first message) and user attachments (last message) keep their slots; extra images go to the follow-up.
    const reserved = (i === 0 && audio ? 1 : 0) + (i === out.messages.length - 1 ? att.files.length : 0);
    const { here, overflow: overflowImgs } = splitImages(imgs, files.length, reserved);
    for (const f of here) files.push(new AttachmentBuilder(f.path, { name: f.name }));
    const links = i === out.messages.length - 1 ? tail : [];
    const buttons = links.map((l) => new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(l.label).setURL(l.url));
    if (m.paste) buttons.unshift(new ButtonBuilder().setCustomId(SEND_BUTTON_ID).setStyle(ButtonStyle.Primary).setLabel("Send to FIRSTMATE"));
    const components = buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [];
    if (i === out.messages.length - 1) for (const f of att.files.slice(0, Math.max(0, 10 - files.length - (audio && i === 0 ? 1 : 0)))) files.push(new AttachmentBuilder(f.path, { name: f.name }));
    const reply = i === 0 && replyTo ? { reply: { messageReference: replyTo.id, failIfNotExists: false } } : {};
    // Owner 2026-10-15: the spoken audio rides on the first message (one message, one notification).
    const withAudio = i === 0 && audio && files.length < 10;
    if (withAudio) files.push(new AttachmentBuilder(audio, { name: audioFile }));
    let content = withAudio && m.content.length <= 1997 ? `🔊 ${m.content}` : m.content;
    // Owner 2026-10-18: a dashboard link right above the audio (or at the end when there is no audio).
    const dashHere = audio ? withAudio : i === out.messages.length - 1;
    const spacer = withAudio ? "\n\u200b" : ""; // owner 2026-10-19: spacer only above the audio player
    if (dashHere) ({ content, followup } = attachTail(content, tailBlock, spacer));
    const loud = audio ? withAudio : i === 0;
    const sent = own(await target.send({ content, files, components, ...reply, ...(loud ? NO_PINGS : QUIET) }));
    outActor.send({ type: "CHUNK_SENT" });
    sink?.messages.push(sent);
    posted++;
    answerIds.push(sent.id);
    last = sent;
    lastText = sent;
    if (dashHere) {
      dashSent = sent;
      tailSent = sent;
    }
    for (let j = 0; j < overflowImgs.length; j += 10) {
      last = own(await target.send({ content: "", files: overflowImgs.slice(j, j + 10).map((f) => new AttachmentBuilder(f.path, { name: f.name })), ...QUIET }));
      sink?.messages.push(last);
      answerIds.push(last.id);
    }
    if (followup) {
      last = own(await target.send({ content: followup, ...QUIET }));
      sink?.messages.push(last);
      answerIds.push(last.id);
      if (dashHere) tailSent = last;
    }
    followup = undefined;
  }
  // Owner 2026-12-08 (card job-start-channel-link-done-emoji): record start messages so missing job channels are
  // backfilled once created and 💯 is added when the card transitions to done.
  const startMsg = dashSent ?? lastText;
  const startTailMsg = tailSent ?? startMsg;
  const trackedCardIds = explicitCardIds.length ? explicitCardIds : primaryCardId ? [primaryCardId] : sink?.card ? [sink.card] : [];
  if (!noDash && startMsg && trackedCardIds.length) {
    for (const cid of trackedCardIds) {
      const card = cardsForStart.find((c) => c.id === cid);
      const chId =
        cid === primaryCardId
          ? jobChannelId
          : resolveCardJobChannel(cid, cardsForStart, (t) => mirror.byJob(t)?.channelId, target.id);
      if (
        shouldTrackStartMessage({
          cardId: cid,
          cardStatus: card?.s,
          cardHasJob: cardJobTokens(card?.job).length > 0,
          explicitRef: explicitCardIds.includes(cid),
          targetChannelId: target.id,
          jobChannelId: chId,
          isMirroredJobChannel: isMirroredJobCh,
          isFirstmateOrStack,
        })
      ) {
        const tailContent = startTailMsg?.content ?? startMsg.content ?? "";
        const linked = Boolean(
          chId && (hasChannelLink(rawText, chId) || hasChannelLink(tailContent, chId) || hasChannelLink(startMsg.content ?? "", chId)),
        );
        jobStarts.record({
          cardId: cid,
          channelId: target.id,
          messageId: startMsg.id,
          ...(startTailMsg && startTailMsg.id !== startMsg.id ? { tailMessageId: startTailMsg.id } : {}),
          channelLinked: linked,
          ...(chId ? { jobChannelId: chId } : {}),
        });
      }
    }
  }
  fmAnswerPosted(target.id, replyTo, answerIds); // card fm-clean-channel: quick-answer parts of a tracked turn
  for (const d of tbl.tmpDirs ?? []) rmSync(d, { recursive: true, force: true });
  // In voice mode the owner is offered the choice first (see offerQuestionsInVoice).
  // Owner 2026-10-27: a question whose menu is still open is not asked again; link the open menu instead.
  if (ask.questions && !sink?.allowReask) ask.questions = (await stopAnsweredQuestions(target, ask.questions, text, sink, () => posted++)) ?? null;
  let movedMenus: MenuMove[] = [];
  // Card fm-asks-never-in-firstmate (review F9): where the menu goes, resolved once (questions channel for FIRSTMATE).
  const home = ask.questions ? await menuHome(target, replyTo?.id) : { target };
  if (ask.questions) {
    // Owner 2026-11-10 (card ask-answer-once): any channel, any age; an answered question is never posted again.
    // Card ux-reask-loop-break: a question the breaker let through above is not held back here.
    const all = ask.questions;
    const forced = new Set(all.filter((q) => repostedAsks.has(q)));
    const d = sink?.allowReask
      ? { keep: all, repeated: [] }
      : dropRepeatedQuestions(all.filter((q) => !forced.has(q)), asks.openSets(), asks.answeredSets(), sink?.card);
    // Card ux-one-menu-per-card: a question the job closed in another channel (same card, near-duplicate, 24 h) and asks
    // again here posts; its old menu message becomes a link to the new menu (moveOldMenus).
    movedMenus = sink?.card ? findMoves({ questions: d.keep, card: sink.card, channelId: home.target.id, closed: asks.closedForCard(sink.card, Date.now() - ONE_MENU_WINDOW_MS), now: Date.now() }) : [];
    // Card ux-reask-loop-break: an answered repeat held back REASK_DROP_LIMIT times in this channel posts once too.
    const broken = new Set<string>();
    for (const r of d.repeated) {
      if (!r.answered) continue;
      const q = all.find((x) => x.question === r.question);
      const key = reaskKey(target.id, { channelId: r.channelId ?? target.id, messageId: r.messageId, question: r.question });
      const b = q && reaskBreaker.drop(key);
      if (!q || !b || !b.post) continue;
      const url = r.messageId ? `https://discord.com/channels/${GUILD_ID}/${r.channelId ?? target.id}/${r.messageId}` : "";
      forced.add(q);
      // sendQuestions marks the set, so the 60 s repeat sweep does not close it again; the 🔁 line goes out with the menu.
      repostedAsks.set(q, { key, label: answerLabel({ answer: r.answer ?? [] }), drops: b.drops, url });
      broken.add(r.question);
    }
    if (d.repeated.length) {
      if (d.repeated.length > broken.size) log(`ask: dropped ${d.repeated.length - broken.size} repeated question(s) in ${target.id}`);
      const link = (r: { question: string; messageId?: string; channelId?: string }) => (r.messageId && r.channelId ? `[${r.question.slice(0, 80)}](<https://discord.com/channels/${GUILD_ID}/${r.channelId}/${r.messageId}>)` : r.question.slice(0, 80)); // no guessed channel (link audit 2026-11-15)
      // One link per menu (two new questions can match one open menu).
      const waiting = [...new Map(d.repeated.filter((r) => !r.answered).map((r) => [r.messageId ?? r.question, link(r)])).values()];
      if (waiting.length) {
        const w = await target.send({ content: `⏳ Still waiting: ${waiting.join(" · ")}`.slice(0, 1900), flags: 4 | 4096, allowedMentions: { parse: [] } }).catch(() => undefined);
        if (w) {
          posted++;
          // Card ux-one-menu-per-card review: an ask-only /post whose questions are all linked returns this line
          // (and stillOpen), not "nothing was posted".
          sink?.messages.push(w);
          // Card delete-answered-pointers: this line goes away when the menus it links are answered.
          for (const r of d.repeated) {
            const owner = !r.answered && r.messageId ? asks.setForMessage(r.messageId) : null;
            if (owner) asks.recordPointer(owner.setId, w.channelId, w.id);
          }
        }
        last = w ?? last;
      }
    }
    // Card ask-answer-once: the posting job gets the recorded answer (/post alreadyAnswered); an empty answer = the owner responded without a stored pick (late tap, reaction, reply): read the link.
    for (const r of d.repeated) if (r.answered && sink && !broken.has(r.question)) (sink.already ??= []).push({ question: r.question, answer: r.answer ?? [], url: r.messageId ? `https://discord.com/channels/${GUILD_ID}/${r.channelId ?? target.id}/${r.messageId}` : "" });
    // Card ux-one-menu-per-card: the job learns its question is already open there (do not close and post it again).
    for (const r of d.repeated) if (!r.answered && sink) (sink.stillOpen ??= []).push({ question: r.question, url: r.messageId ? `https://discord.com/channels/${GUILD_ID}/${r.channelId ?? target.id}/${r.messageId}` : "" });
    const keep = all.filter((q) => forced.has(q) || d.keep.includes(q));
    ask.questions = keep.length ? keep : null;
  }
  // Card autogrind-auto-decider (owner 2026-11-19): a set with no hard gate gets no menu (and no voice offer); the bot
  // answers it, posts one 🤖 line with ↩️ Reverse and hands the answer turn to the session.
  if (ask.questions) {
    const line = await autoDecide(home, ask.questions, text, sink, answerIds);
    if (line) {
      posted++;
      last = line.channelId === target.id ? line : (last ?? line);
      ask.questions = null;
    }
  }
  if (ask.questions) {
    if (voicechat.active && voiceTurn) {
      await offerQuestionsInVoice(target, ask.questions);
      posted++;
      if (movedMenus.length) log(`one menu per card: voice offer, old menus not moved: ${movedMenus.map((m) => `${m.setId}/${m.messageId}`).join(", ")}`);
    }
    else {
      // Card ux-reask-loop-break: the 🔁 line goes out only with a text menu (not on a voice turn), next to the menu
      // (card fm-asks-never-in-firstmate: a FIRSTMATE menu goes to the questions channel).
      const loopLine = await postLoopBreaks(home.target, ask.questions);
      const q = await sendQuestions(home.target, ask.questions, sink, home.replyToId, answerIds, home.relay);
      if (q) posted++;
      if (loopLine && q) {
        posted++;
        sink?.messages.push(loopLine);
      } else if (loopLine) await loopLine.delete().catch(() => undefined); // no menu: no orphaned 🔁 line
      // The repost counts as used only once its menu is out; a failed send leaves it for the next ask.
      if (q) for (const x of ask.questions) { const r = repostedAsks.get(x); if (r) reaskBreaker.markPosted(r.key); }
      if (q && movedMenus.length) await moveOldMenus(movedMenus, q, sink?.asks.at(-1)?.menus ?? [], ask.questions).catch((e: Error) => log(`one menu per card: move failed: ${e.message}`));
      // A moved menu is in another channel: callers reply to a message in `target`; a menu-only answer returns the menu
      // (review F8: callers test it as "posted", and 🔊 goes on it as before).
      last = q && q.channelId === target.id ? q : (last ?? q);
    }
  }
  const fallback = emptyAnswerFallback(plan.blank, posted);
  if (fallback) {
    log(`empty answer: nothing left to post in ${target.id} (run ${runId ?? "?"}); sent fallback line`);
    const f = own(await target.send({ content: fallback, ...(replyTo ? { reply: { messageReference: replyTo.id, failIfNotExists: false } } : {}), ...NO_PINGS }));
    sink?.messages.push(f);
    last = f;
  }
  // Owner 2026-11-14: 🔊 on every response (FIRSTMATE, stacks, job channels). It goes on the last answer-text
  // message, not on a menu (menu closes drop their rows); a menu-only answer gets it on the menu.
  const spoken = prepareOutbound(text).messages.filter((m) => !m.paste).map((m) => m.content).join("\n");
  const speakOn = lastText ?? last;
  if (speakOn && speakable(spoken)) void addSpeakButton(speakOn, spoken, audioFile);
  if (sink) sink.lastText = lastText;
  outActor.send({ type: "SEND_OK" });
  outActor.send(inFirstmate ? { type: "APPLY_FIRSTMATE_CHROME" } : { type: "APPLY_STANDARD_CHROME" });
  outActor.send({ type: "CHROME_DONE" });
  outActor.send({ type: "CLEANUP_DONE" });
  return last;
  } catch (err) {
    outActor.send({ type: "DELIVERY_ERROR", error: err instanceof Error ? err.message : String(err) });
    outActor.send({ type: "CLEANUP_DONE" });
    throw err;
  } finally {
    outActor.stop();
  }
}

const asks = new AskStore(STATE_DIR);
setRefExpander((ids) => asks.answerIdsFor(ids)); // card needs-you-route-answered
setCardSource((ids) => asks.answeredCards(ids)); // card ux-answer-moves-card: an answered set moves its own card
setAppliedSink((setId, at) => asks.markApplied(setId, at)); // once per answer

/**
 * Card fm-asks-never-in-firstmate & fm-route-ask-answers-to-stack: the message an answer turn runs on,
 * plus relay metadata so FIRSTMATE can route relayed #❓-firstmate-questions turns to their card/domain stack.
 */
type ResolvedAnswerAnchor = { anchor: Message; relayed: boolean; askSetId?: string; askCardId?: string; askMeta?: AskRouteMeta };
function snapshotAskMeta(set: AskRouteMeta | null | undefined): AskRouteMeta | undefined {
  if (!set) return undefined;
  return {
    ...(set.card ? { card: set.card } : {}),
    ...(set.messageIds ? { messageIds: { ...set.messageIds } } : {}),
    ...(set.partIds ? { partIds: [...set.partIds] } : {}),
    ...(set.answerIds ? { answerIds: [...set.answerIds] } : {}),
    ...(set.sourceId ? { sourceId: set.sourceId } : {}),
    ...(set.relay ? { relay: { ...set.relay } } : {}),
    ...(set.questions ? { questions: set.questions.map((q) => ({ id: q.id, question: q.question })) } : {}),
  };
}
function relayedTurnMeta(r: ResolvedAnswerAnchor, extraCardId?: string, extraCardIds?: string[]): Partial<HandleTurnInput> {
  if (!r.relayed) return {};
  const askCardId = r.askCardId ?? extraCardId;
  const mergedIds = [...new Set([...(askCardId ? [askCardId] : []), ...(extraCardIds ?? [])])];
  return {
    fromQuestions: true,
    ...(r.askSetId ? { askSetId: r.askSetId } : {}),
    ...(askCardId ? { askCardId } : mergedIds.length === 1 ? { askCardId: mergedIds[0] } : {}),
    ...(mergedIds.length > 1 ? { askCardIds: mergedIds } : {}),
    ...(r.askMeta ? { askMeta: r.askMeta } : {}),
  };
}
/** Shared #🔐-auth-drops poster -> job/stack channel resolver (used by authDropsTurn and answerAnchor). */
function resolveAuthDropsChannel(who: { pane?: string; card?: string; machine?: "rig" | "mac" }): string | null {
  return jobAskChannel(who, { byJob: (t) => mirror.byJob(t)?.channelId, cards: mirror.cards(), threads: stackRouter.tracker.threads, firstmateId: FIRSTMATE_CHANNEL_ID });
}
async function answerAnchor(setId: string | undefined, menu: Message, question: string): Promise<ResolvedAnswerAnchor> {
  const set = setId ? asks.setById(setId) : null;
  const askCardId = set?.card;
  const askMeta = snapshotAskMeta(set);
  const inFirstmate = Boolean(FIRSTMATE_CHANNEL_ID && menu.channelId === FIRSTMATE_CHANNEL_ID);
  const relay = set?.relay;
  const sendable = async (id: string) => {
    const ch = await client.channels.fetch(id).catch(() => null);
    return ch?.isSendable() && "messages" in ch ? ch : null;
  };
  const anchorDeps = {
    fetchMessage: async (cid: string, mid: string) => (await sendable(cid))?.messages.fetch(mid).catch(() => null) ?? null,
    sendNote: async (cid: string) => {
      const title = redactKnownSecrets(redact(question).text).text;
      const ch = await sendable(cid);
      return (await ch?.send({ content: answerNoteLine(menu.channelId, title, menu.url), flags: 4 | 4096, allowedMentions: { parse: [] } }).catch((e: Error) => void log(`answer note: ${e.message}`))) ?? null;
    },
  };
  if (!relay) {
    // Card ux-audit-f-20261214: #🔐-auth-drops is unmapped in CHANNELS, so an answered ask menu there must relay
    // to its poster's job/stack channel (else FIRSTMATE) instead of dropping silently in handleTurn().
    const parentId = menu.channel.isThread() ? menu.channel.parentId : null;
    let posterPick = authPosters.pick(menu.id);
    if (!posterPick && set?.messageIds) {
      for (const mid of Object.values(set.messageIds)) {
        if (mid === menu.id) continue;
        posterPick = authPosters.pick(mid);
        if (posterPick) break;
      }
    }
    const authTarget = authDropsAskTarget(
      {
        channelId: menu.channelId,
        parentId,
        authDropsId: AUTH_DROPS_CHANNEL_ID,
        firstmateId: FIRSTMATE_CHANNEL_ID,
        poster: posterPick?.poster ?? null,
        card: askCardId,
      },
      resolveAuthDropsChannel,
    );
    if (!authTarget) {
      return { anchor: menu, relayed: inFirstmate, ...(setId ? { askSetId: setId } : {}), ...(askCardId ? { askCardId } : {}), ...(askMeta ? { askMeta } : {}) };
    }
    const r = await relayWithFallback(authTarget, FIRSTMATE_CHANNEL_ID, (cid) => resolveAnswerAnchor({ channelId: cid }, menu, anchorDeps));
    if (r.via === "menu") {
      log(`ask ${setId}: auth-drops answer relay failed (target ${authTarget.channelId} and FIRSTMATE unreachable); staying on menu ${menu.id}`);
    } else {
      log(`ask ${setId}: auth-drops answer relayed to ${r.channelId} via ${r.via}${r.fellBack ? " (FIRSTMATE fallback)" : ""}`);
    }
    return { anchor: r.anchor, relayed: !authTarget.keepInFirstmate && (r.via !== "menu" || inFirstmate), ...(setId ? { askSetId: setId } : {}), ...(askCardId ? { askCardId } : {}), ...(askMeta ? { askMeta } : {}) };
  }
  const r = await resolveAnswerAnchor(relay, menu, anchorDeps);
  log(`ask ${setId}: answer relayed to ${relay.channelId} via ${r.via}`); // card fm-asks-never-in-firstmate (live check)
  return { anchor: r.anchor, relayed: r.via !== "menu" || inFirstmate, ...(setId ? { askSetId: setId } : {}), ...(askCardId ? { askCardId } : {}), ...(askMeta ? { askMeta } : {}) };
}
/** Card fm-12h-triage (owner 2026-11-29): who posted each #🔐-auth-drops message (src/authdrops.ts). */
const authPosters = new AuthDropPosters(join(STATE_DIR, "auth-drop-posters.json"));
/**
 * Card fm-12h-triage (owner 2026-11-29): an owner message in #🔐-auth-drops (text, screenshot, voice) goes to the job
 * that posted the login there (reply target first, else the newest recent poster), else to FIRSTMATE. It runs as an
 * owner turn in that channel (a busy job pane gets it queued), on one silent 🔐 line there. Never dropped silently.
 */
async function authDropsTurn(msg: Message, text: string, authorId: string, replyRef: string | undefined): Promise<void> {
  const voice = [...msg.attachments.values()].filter((a) => isVoice(a));
  let said = text;
  let voiceFailed = false;
  for (const v of voice) {
    try {
      const t = (await transcribe(v.url)).trim();
      if (t) said = said ? `${said}\n${t}` : t;
    } catch (e) {
      voiceFailed = true;
      log(`auth-drops: voice ${msg.id}: ${(e as Error).message}`);
    }
  }
  const attachments = [...msg.attachments.values()].filter((a) => !isVoice(a)).map((a) => ({ name: a.name, url: a.url }));
  if (!said.trim() && !attachments.length) {
    if (voice.length)
      await msg.reply({ content: voiceFailed ? "⚠️ I couldn't transcribe that voice message. Please type it instead." : "🎙️ I could not hear speech in that voice message. Please type it.", ...NO_PINGS }).catch(() => undefined);
    return;
  }
  const pick = authPosters.pick(replyRef);
  let to = authDropTarget(pick?.poster ?? null, resolveAuthDropsChannel, FIRSTMATE_CHANNEL_ID);
  // Codes and tokens never reach a model or the note line (AGENTS.md): known secrets, redact() rules, then code-like words.
  const safe = maskCodes(redactKnownSecrets(redact(said).text).text);
  const sendNote = async (channelId: string) =>
    (await privateChannel(channelId))
      ?.send({ content: authDropNoteLine(msg.channelId, safe.text, attachments.length, msg.url), flags: 4 | 4096, allowedMentions: { parse: [] } })
      .catch((e: Error) => void log(`auth-drops: forward note ${channelId}: ${e.message}`));
  let note = await sendNote(to.channelId);
  // A job channel that is gone (not archived yet): FIRSTMATE gets it instead (review F6).
  if (!note && to.kind === "job") {
    to = { channelId: FIRSTMATE_CHANNEL_ID, kind: "firstmate" };
    note = await sendNote(to.channelId);
  }
  if (!note) {
    log(`auth-drops: message ${msg.id} lost (target ${to.channelId} unreachable)`);
    await msg.reply({ content: "⚠️ I could not pass this on. Please write it in FIRSTMATE.", ...NO_PINGS }).catch(() => undefined);
    return;
  }
  log(`auth-drops: owner message ${msg.id} (${attachments.length} attachment(s), voice ${voice.length}) → ${to.kind} ${to.channelId} via ${pick?.why ?? "no poster"}${pick?.poster.pane ? ` pane ${pick.poster.pane}` : ""}${pick?.poster.card ? ` card ${pick.poster.card}` : ""} (note ${note.id})`);
  void msg.react("📨").catch(() => undefined);
  const ack = await msg.reply({ content: `📨 Sent to ${to.kind === "job" ? "the job that posted this sign-in" : "FIRSTMATE"}: ${channelMention(to.channelId)}`, ...QUIET }).catch(() => undefined);
  // The conversation stays with this poster: a reply to the owner's message or to the 📨 line goes the same way (review F4).
  authPosters.record([msg.id, ack?.id], to.kind === "job" ? (pick?.poster ?? {}) : {});
  if (shouldRecordOwnerPrompt({ authorId, ownerId: OWNER_ID, relayedOwner: true, text: safe.text, attachmentCount: attachments.length + (voice.length > 0 ? 1 : 0) })) {
    recordOwnerPrompt({
      id: msg.id,
      aliases: [msg.id, note.id],
      at: msg.createdTimestamp || Date.now(),
      origin: "auth-drops",
      sourceChannelId: msg.channelId,
      sourceChannelName: promptChannelName(msg.channelId, "🔐-auth-drops"),
      sourceUrl: msg.url,
      text: safe.text,
      voice: voice.length > 0,
      attachments: attachments.map((a) => a.name),
      forcePrivate: true,
      destChannelId: to.channelId,
      destChannelName: promptChannelName(to.channelId),
      destUrl: note.url,
      ...(pick?.poster.card ? { cardId: pick.poster.card } : {}),
    });
  }
  const quoted = replyRef ? await fetchQuoted(msg.channelId, replyRef) : null;
  const turn = authDropTurnText({ said: safe.text, masked: safe.masked, attachmentCount: attachments.length, url: msg.url, poster: pick?.poster ?? null, why: pick?.why ?? "none" });
  // asOwner without fromVoice: routeFirstmate() keeps a FIRSTMATE forward with FIRSTMATE's own session (no stack thread),
  // which is the session that posted a login without a pane.
  await handle(note, { authorId, text: turn, attachments, quote: quoteReplyBlock(quoted ? { ...quoted, content: maskCodes(quoted.content).text } : null) });
}
/** Card ux-reask-loop-break: no-reask drops per channel; the 4th ask of a held-back question posts its menu once. */
const reaskBreaker = new ReaskBreaker(join(STATE_DIR, "reask-drops.json"));
/**
 * Questions the breaker let through, with their breaker key and the 🔁 line facts: the exact-repeat filter
 * (dropRepeatedQuestions) must not hold them back again, and the key is marked posted once the menu is sent.
 */
const repostedAsks = new WeakMap<AskQuestion, { key: string; label: string; drops: number; url: string }>();

/** Posts the loop-break line above held-back questions' menu and logs each (card ux-reask-loop-break). */
async function postLoopBreaks(target: SendableChannels, questions: AskQuestion[]): Promise<Message | undefined> {
  const lines: string[] = [];
  for (const q of questions) {
    const r = repostedAsks.get(q);
    if (!r) continue;
    log(`ask: re-ask loop broken in ${target.id} after ${r.drops} drops; posting the menu once: ${q.question.slice(0, 80)}`);
    lines.push(loopBreakLine(r.label, r.drops, r.url));
  }
  if (!lines.length) return undefined;
  return target.send({ content: lines.join("\n").slice(0, 1900), flags: 4 | 4096, allowedMentions: { parse: [] } }).catch(() => undefined);
}

/**
 * Owner 2026-10-31 (card no-reask-answered): a question the owner answered in the last 7 days (any channel, same
 * topic and options) is not posted again. The asking channel gets the earlier answer back (the session reads it
 * there, and /post returns it as `alreadyAnswered`), and FIRSTMATE gets one short line. Returns the questions to post.
 */
/** Card ids on the FIRSTMATE board (reask card-id match); empty when items.json cannot be read. */
function boardCardIds(): Set<string> {
  return new Set((readItems(process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json")) ?? []).map((x) => x.id));
}

async function stopAnsweredQuestions(target: SendableChannels, questions: AskQuestion[], context: string, sink?: SendSink, onSent?: () => void): Promise<AskQuestion[] | undefined> {
  const answered = asks.answeredQuestions();
  if (!answered.length) return questions;
  const lines: string[] = [];
  let sentReask: Message | undefined;
  let repeat = false;
  const plan = planReask(questions, answered, target.id, reaskBreaker, { card: sink?.card, context, knownCards: boardCardIds() });
  const keep = plan.keep;
  const earlierUrl = (e: { channelId: string; messageId?: string }) => (e.messageId ? `https://discord.com/channels/${GUILD_ID}/${e.channelId}/${e.messageId}` : "");
  // Card ux-reask-loop-break: held back REASK_DROP_LIMIT times in this channel → the menu posts once, under the earlier
  // reply (sendText posts the 🔁 line right before the menu).
  for (const r of plan.reposted) repostedAsks.set(r.q, { key: r.key, label: answerLabel(r.match.earlier), drops: r.drops, url: earlierUrl(r.match.earlier) });
  for (const { q, match: m } of plan.dropped) {
    const e = m.earlier;
    const url = earlierUrl(e);
    log(`ask: not re-asked in ${target.id} (score ${m.score.toFixed(2)}): ${q.question.slice(0, 80)}`);
    (sink ? (sink.already ??= []) : []).push({ question: q.question, answer: e.answer, url });
    const key = reaskKey(target.id, e);
    if (reaskFed.has(key)) repeat = true;
    reaskFed.set(key, Date.now());
    lines.push(`↩️ Already answered: **${answerLabel(e).slice(0, 300)}**${url ? ` (${url})` : ""} for "${q.question.slice(0, 120)}"`);
  }
  if (lines.length) {
    const body = `${lines.join("\n")}\nNo new menu was posted. Act on the earlier answer only if it is the same decision; if your question asks something else (another leg, item or action), ask again and start the question with \"New question (not <the earlier one>):\" so it posts.`.slice(0, 1900);
    const sent = await target.send({ content: body, allowedMentions: { parse: [] } }).catch(() => undefined);
    if (sent) sink?.messages.push(sent);
    if (sent) onSent?.();
    sentReask = sent;
    if (FIRSTMATE_CHANNEL_ID && target.id !== FIRSTMATE_CHANNEL_ID && !repeat) {
      const where = sent ? sent.url : channelMention(target.id);
      const fm = await privateChannel(FIRSTMATE_CHANNEL_ID).catch(() => null);
      for (const l of lines) await fm?.send({ content: `${l.slice(0, 1700)} · re-ask stopped in ${where}`, flags: 4 | 4096, allowedMentions: { parse: [] } }).catch(() => undefined);
    }
  }
  // A run's own ask block (no /post caller to read `alreadyAnswered`): when nothing is left to ask, the earlier answers
  // go back to the session as the owner's next turn, once per earlier answer (a session that asks again is not fed again).
  if (lines.length && !keep.length && !sink && sentReask && !repeat) {
    const text = `Answers (the owner already answered these earlier; do not ask again if it is the same decision; a question about another leg, item or action needs a new menu that starts with "New question (not …):"):\n${lines.join("\n")}`;
    void handle(sentReask, { authorId: OWNER_ID, text, auto: true }).catch((e) => log(`reask feed-back failed: ${(e as Error).message}`));
  }
  return keep.length ? keep : undefined;
}
/** Earlier answers already sent back per asking channel (in memory: after a restart one repeat is sent again). */
const reaskFed = new Map<string, number>();

/**
 * Voice conversation mode (src/voicechat.ts). The owner joining "🎧 OMP Voice" turns it on and
 * leaving turns it off. Spoken messages are answered in the channel or thread the owner last
 * wrote in, exactly like a voice message attachment.
 */
const voicechat = new VoiceChat({
  guildId: GUILD_ID,
  channelId: VOICE_CHANNEL_ID,
  ownerId: OWNER_ID,
  onTranscript: (text) => onVoiceTranscript(text),
  log,
});
// Each run's question style follows the live voice state at its start (owner 2026-10-18). ownerInCall
// stays true while our voice connection reconnects; /health keeps `active`.
setOwnerInVoiceProbe(() => voicechat.ownerInCall);
let lastOwnerChannelId: string | null = null;

/** Questions waiting for a spoken answer. Only one set at a time, like the button flow. */
interface VoiceAsk {
  setId: string;
  channelId: string;
  questions: AskQuestion[];
  mode: "choose" | "answering";
  qi: number;
}
let voiceAsk: VoiceAsk | null = null;

/** In voice mode the buttons are not posted until the owner asks for them. */
async function offerQuestionsInVoice(target: SendableChannels, questions: AskQuestion[]): Promise<void> {
  const set = asks.create(target.id, questions);
  voiceAsk = { setId: set.setId, channelId: target.id, questions, mode: "choose", qi: 0 };
  const n = questions.length;
  const s = n === 1 ? "" : "s";
  await target.send({ content: `❓ ${n} question${s} — say **"read them out"** or **"post them"**.`, ...QUIET });
  await say(`I have ${n} question${s}. Read them out, or post them?`);
}

function spokenQuestion(a: VoiceAsk): string {
  const q = a.questions[a.qi]!;
  const head = a.questions.length > 1 ? `Question ${a.qi + 1} of ${a.questions.length}. ` : "";
  const opts = q.options.map((o, i) => `${i + 1}. ${o}`).join(". ");
  return `${head}${q.question} ${opts}.${q.multi ? " You can say more than one number." : ""}`;
}

/**
 * A spoken utterance while questions are open. True when it answered them (or chose how to get
 * them); anything else is left alone and becomes a normal free-text message.
 */
/** Which limit stopped a run: the no-activity limit (owner 2026-10-19) or the hard cap. */
function limitText(res: { idle?: boolean }): string {
  return res.idle ? `${Math.round(IDLE_TIMEOUT_MS / 60_000)}-minute no-activity limit (no log change)` : `${Math.round(RUN_TIMEOUT_MS / 60_000)}-minute limit`;
}

/** Owner 2026-10-19: time-limit auto-continues in a row, per answer channel/thread (reset by a normal finish or Stop). */
const autoContinues = new Map<string, number>();

async function handleVoiceAsk(text: string): Promise<boolean> {
  const a = voiceAsk;
  if (!a) return false;
  const target = await privateChannel(a.channelId);
  if (!target) {
    voiceAsk = null;
    return false;
  }
  if (a.mode === "choose") {
    const intent = spokenIntent(text);
    if (intent === "post") {
      voiceAsk = null;
      await sendQuestions(target, a.questions);
      await say("Posted.");
      return true;
    }
    if (intent !== "read") {
      voiceAsk = null;
      return false;
    }
    a.mode = "answering";
    a.qi = 0;
    await say(spokenQuestion(a));
    return true;
  }
  const q = a.questions[a.qi]!;
  const picks = parseSpokenNumbers(text);
  if (!picks || picks.some((n) => n > q.options.length) || (!q.multi && picks.length > 1)) {
    voiceAsk = null;
    return false;
  }
  const r = asks.answer(AskStore.customId(a.setId, a.qi), picks.map((n) => String(n - 1)));
  if (typeof r === "object" && r) closeRepeatsOf(r.setId); else closeRepeatsOfQid(AskStore.customId(a.setId, a.qi));
  if (r === "unknown") {
    voiceAsk = null;
    return false;
  }
  const note = await target.send({ content: `🎙️ **${q.question}** → ${picks.map((n) => q.options[n - 1]).join(", ")}`, ...QUIET });
  if (r === "partial") {
    a.qi++;
    await say(spokenQuestion(a));
    return true;
  }
  voiceAsk = null;
  log(`ask ${r.setId}: answered by voice; sending as the owner's next turn`);
  await handle(note, { authorId: OWNER_ID, text: answersText(r) });
  return true;
}

/** A transcribed utterance from the voice channel, handled as the owner's typed message. */
/** Pre-encoded hold-music clips (scripts/hold-music.sh). */
function holdTracks(): string[] {
  try {
    const dir = join(STATE_DIR, "hold-music", "ready");
    return readdirSync(dir).filter((f) => f.endsWith(".ogg") && !f.includes(".tmp") && !f.includes(".part")).map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** Speak in the call and log it to the transcript. */
async function say(text: string): Promise<void> {
  void transcriptLog(`🤖 **OMP:** ${text}`);
  await voicechat.speak(text);
}

/** Append one turn to 📝 voice-transcript (best effort). */
async function transcriptLog(line: string): Promise<void> {
  const ch = await privateChannel(VOICE_TRANSCRIPT_CHANNEL_ID).catch(() => null);
  if (ch) await ch.send({ content: line.slice(0, 1900), ...QUIET }).catch((e) => log(`transcript log: ${(e as Error).message}`));
}

async function onVoiceTranscript(text: string): Promise<void> {
  if (await handleVoiceAsk(text)) return;
  const target = (lastOwnerChannelId ? await privateChannel(lastOwnerChannelId) : null) ?? (await privateChannel(VOICE_FALLBACK_CHANNEL_ID));
  if (!target) {
    log("voice: nowhere to answer");
    return;
  }
  const member = await client.guilds.cache.get(GUILD_ID)?.members.fetch(OWNER_ID).catch(() => null);
  const parts = voiceHeaderParts(member?.displayName ?? "the owner", text);
  const note = await target.send({ content: parts[0]!, ...QUIET });
  for (const part of parts.slice(1)) await target.send({ content: part, ...QUIET }).catch((e) => log(`voice part: ${(e as Error).message}`));
  void transcriptLog(`🎙️ **${member?.displayName ?? "Owner"}:** ${text}`);
  // Owner pick 2026-10-13: short acknowledgement so the thinking time is not dead air.
  // Then quiet hold music until the answer is spoken (stops automatically when speech starts).
  const turn = new CallTurn(() => void voicechat.speak("One moment.").then(() => voicechat.startHold(holdTracks())).catch(() => {}));
  relayAuthors.set(note.id, OWNER_ID); // the owner's words (recentContext labels them "Jeff", not "OMP")
  voicechat.mark("turn-to-agent", { chars: text.length, channel: target.id });
  if (shouldRecordOwnerPrompt({ authorId: OWNER_ID, ownerId: OWNER_ID, relayedOwner: true, text })) {
    const voiceStack = target.isThread() ? stackRouter.stackByThread(target.id) : undefined;
    const voiceParentId = target.isThread() ? target.parentId : null;
    const voiceAlertStack = ALERT_CHANNELS[target.id]?.listen ?? (voiceParentId ? ALERT_CHANNELS[voiceParentId]?.listen : undefined);
    const voiceParentName = target.isThread() ? target.parent?.name : undefined;
    const voiceMirrored = mirror.resolve(target.id, voiceParentId).entry;
    const voiceJobCard = voiceMirrored && voiceMirrored.channelId !== FIRSTMATE_CHANNEL_ID
      ? cardForMirroredPane(voiceMirrored.paneId, voiceMirrored.tab)
      : undefined;
    const voiceTrading =
      voiceStack?.name.toLowerCase() === "trading" ||
      voiceAlertStack?.toLowerCase() === "trading" ||
      isTradingChannel(target.id, [promptChannelName(target.id), voiceMirrored?.name, voiceParentName]) ||
      Boolean(voiceJobCard && isTradingCard(voiceJobCard));
    const voiceNoSummarize =
      localOmps.has(target.id) ||
      target.id === LOCAL_MODEL_CHANNEL_ID ||
      CONFIG.unrestrictedChannelIds.includes(target.id) ||
      Boolean(voiceParentId && CONFIG.unrestrictedChannelIds.includes(voiceParentId)) ||
      Boolean(isolatedTag(models.resolveOverride(modelOverrides, target.id, voiceParentId)));
    recordOwnerPrompt(
      {
        id: note.id,
        aliases: [note.id],
        at: note.createdTimestamp || Date.now(),
        origin: "voice-call",
        sourceChannelId: target.id,
        sourceChannelName: promptChannelName(target.id),
        sourceUrl: note.url,
        text,
        voice: true,
        forcePrivate: voiceTrading,
        ...(voiceNoSummarize ? { noSummarize: true } : {}),
        ...(voiceStack
          ? { stack: voiceStack.name, stackEmoji: voiceStack.emoji, destChannelId: target.id, destChannelName: `#${voiceStack.name} stack`, destUrl: note.url }
          : voiceTrading
            ? { stack: "trading" }
            : {}),
      },
      target.id === FIRSTMATE_CHANNEL_ID,
    );
  }
  // Card jev-fast-router (owner 2026-11-10 20:50): with the fast path the voice front speaks at once instead;
  // handle() calls the fallback only for turns it does not speak (router skipped or failed, a joined prompt).
  const targetParentId = target.isThread() ? target.parentId : null;
  const targetFastDisabled = channelRunOverrides(target.id, targetParentId, CONFIG).fastChatDisabled;
  if (!CONFIG.features.fastRouter || targetFastDisabled) turn.fallback();
  else if (lightRunning < LIGHT_MAX) {
    // Owner live test 2026-11-11: the stack router took 3 s before the fast step even started. The voice front starts
    // now, with the transcript; fastTurn uses it (here or in a stack thread copy); the turn's end stops an unused one.
    const abort = new AbortController();
    earlyFronts.set(turn, { front: startVoiceFront(text, recentContext(note, target), abort.signal, { t0: turn.t0, target, msg: note }), abort });
    turn.onEnd(() => abort.abort());
  }
  try {
    await handle(note, { authorId: OWNER_ID, text, fromVoice: true, ...(CONFIG.features.fastRouter ? { callState: turn } : {}) });
  } finally {
    // Backstop: handle() returned or threw (answered, enqueued, or an earlier route took the turn: a menu answer, a
    // busy job pane) and nothing was said for this turn: today's start, never a silent call. A turn handed to a stack
    // thread or job copy is ended by that copy's run (handOverCall).
    if (!turn.forwarded) turn.end();
  }
}

/**
 * One message per question. Options are written out in full as a numbered list (select menus cut
 * long labels off on phones), with one short number button each. Multi-select: buttons toggle,
 * then "✅ Done". Owner-only; see src/ask.ts.
 */
const NUM = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];

const CANCELLED_LINE = "🚫 Cancelled by the owner.";

/** 🚫 Cancel (owner 2026-10-25, card ask-cancel-button): close the set, edit every menu, clear linked cards, tell the run. */
async function handleAskCancel(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID || i.message.author.id !== client.user?.id) {
    await i.reply({ content: "Only the owner can cancel a question.", flags: MessageFlags.Ephemeral });
    return;
  }
  const setId = i.customId.slice(ASK_CANCEL_PREFIX.length);
  const before = asks.openSets().find((x) => x.setId === setId);
  const c = asks.cancel(setId);
  if (!c) {
    await clearStaleButtonTap(i, { notice: "This question is no longer open.", line: JANITOR_LINES.ask, keepKept: true });
    return;
  }
  onOwnerStepChanged();
  const del = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`${ASK_DELETE_PREFIX}${setId}`).setLabel("Delete message").setEmoji("🗑️").setStyle(ButtonStyle.Secondary));
  const mark = (t: string) => `${t.slice(0, 2000 - CANCELLED_LINE.length - 2)}\n\n${CANCELLED_LINE}`;
  await i.update({ content: mark(i.message.content), components: [del] });
  // Menus of questions already answered keep their ✅ line; only the open ones are marked.
  const answered = new Set(c.questions.flatMap((q, qi) => (before?.answers[q.id]?.length ? [String(qi)] : [])));
  const open = Object.entries(c.messageIds ?? {}).filter(([qi, id]) => !answered.has(qi) && id !== i.message.id).map(([, id]) => id);
  for (const mid of open) {
    const m = await i.channel?.messages.fetch(mid).catch(() => null);
    if (m) await m.edit({ content: mark(m.content), components: [del] }).catch((e: Error) => log(`cancel edit ${mid}: ${e.message}`));
  }
  log(`ask ${setId}: cancelled by the owner`);
  const cancelActor = botMachines.spawnAskApproval(`ask:${setId}:cancel`, {
    input: { setId, channelId: i.channelId, cardId: c.card ?? null, fmGuardProtected: i.channelId === FIRSTMATE_CHANNEL_ID },
  });
  try {
    cancelActor.send({ type: "OPEN", setId, channelId: i.channelId, cardId: c.card ?? null, fmGuardProtected: i.channelId === FIRSTMATE_CHANNEL_ID });
    cancelActor.send({ type: "ROUTE_AWAITING_OWNER" });
    cancelActor.send({ type: "CANCEL" });
    cancelActor.send({ type: "CHROME_FINALIZED" });
  } finally {
    cancelActor.stop();
  }
  needsYou?.schedule(1_000);
  const cancelMenuIds = [...Object.values(c.messageIds ?? {}), ...(c.partIds ?? [])];
  // Snapshot matched card ids before clearCancelledCards() wipes card.q asynchronously.
  const cancelCardIds = stackRouter.cardRoutes(c.card ? [c.card] : [], cancelMenuIds).cardIds;
  void clearCancelledCards(cancelMenuIds);
  const qs = c.questions.filter((_, qi) => !answered.has(String(qi))).map((q) => `"${q.question.slice(0, 200)}"`).join("; ");
  const given = c.questions.filter((_, qi) => answered.has(String(qi))).map((q) => `- ${q.question.slice(0, 200)} → ${before!.answers[q.id]!.join(", ")}`);
  const text = [`🚫 Owner cancelled question ${qs}. It no longer applies. This is not an answer; do not ask it again unless it becomes relevant.`, ...(given.length ? ["Answers already given in the same menu set:", ...given] : [])].join("\n");
  const at = await answerAnchor(setId, i.message, c.questions[0]?.question ?? ""); // card fm-asks-never-in-firstmate
  await handle(at.anchor, { authorId: i.user.id, text, noMarkQueued: true, ...relayedTurnMeta(at, c.card, cancelCardIds) }).catch((e) => log(`ask ${setId}: cancel note to the run failed: ${(e as Error).message}`));
}

/** Cards whose q points at a cancelled menu: delegates to canonical clearCancelledCards() in src/queued.ts. */
async function clearCancelledCards(menuIds: string[]): Promise<void> {
  const cleared = await clearCancelledTrackerCards(menuIds, { log, hub: turboHub });
  if (cleared.length) trackCardLifecycle(cleared, "cancel");
}

/** 🗑️ Delete message after 🚫 Cancel: remove every menu message of the set; the asks.json record stays. */
async function handleAskDelete(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID || i.message.author.id !== client.user?.id) {
    await i.reply({ content: "Only the owner can delete this.", flags: MessageFlags.Ephemeral });
    return;
  }
  const setId = i.customId.slice(ASK_DELETE_PREFIX.length);
  const c = asks.closedSet(setId);
  if (!c) {
    await clearStaleButtonTap(i, { notice: "This cancelled question record is gone; delete the message manually if needed." });
    return;
  }
  if (!c.cancelled) {
    await i.reply({ content: "Only a cancelled question can be deleted here.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (i.channelId === FIRSTMATE_CHANNEL_ID) {
    await i.reply({ content: "FIRSTMATE keeps every message (owner 2026-11-22); nothing was deleted.", flags: MessageFlags.Ephemeral });
    return;
  }
  await i.deferUpdate();
  const mids = new Set([...(c.partIds ?? []), ...Object.values(c.messageIds ?? {}), i.message.id]);
  for (const mid of mids) {
    const m = await i.channel?.messages.fetch(mid).catch(() => null);
    if (m) await m.delete().catch((e: Error) => log(`ask delete ${mid}: ${e.message}`));
  }
  asks.markDeleted(setId);
  log(`ask ${setId}: cancelled menu deleted (${mids.size} message(s))`);
}

/** Card drop-firstmate-questions-channel (owner 2026-12-09): menus aimed at FIRSTMATE post directly in FIRSTMATE. */
async function menuHome(asked: SendableChannels, replyToId?: string, _stay = false): Promise<{ target: SendableChannels; replyToId?: string; relay?: AskRelay }> {
  return { target: asked, replyToId };
}

/** `replyToId` (owner 2026-10-23): each menu is a reply to the owner's request, so it shows what it belongs to. */
async function sendQuestions(asked: SendableChannels, questions: AskQuestion[], sink?: SendSink, replyToId?: string, answerIds: string[] = [], relay?: AskRelay, stay = false): Promise<Message | undefined> {
  // Owner 2026-12-09 (card drop-firstmate-questions-channel): menus aimed at FIRSTMATE post directly in FIRSTMATE.
  const home = await menuHome(asked, replyToId, stay);
  const target = home.target;
  replyToId = home.replyToId;
  relay = home.relay ?? relay;
  const set = asks.create(target.id, questions, Date.now(), replyToId, relay);
  // Card ux-one-menu-per-card review: the card goes on the set at once (the /post path set it only after all sends), so
  // a post for the same card meanwhile sees this menu.
  if (sink?.card) asks.setCard(set.setId, sink.card);
  asks.recordAnswers(set.setId, answerIds);
  asks.markReposted(set.setId, questions.filter((q) => repostedAsks.has(q)).map((q) => q.id));
  const reply = replyToId ? { reply: { messageReference: replyToId, failIfNotExists: false } } : {};
  const rec = sink ? { setId: set.setId, questions, menus: [] as Message[] } : null;
  if (rec) sink!.asks.push(rec);
  let lastQ: Message | undefined;
  let firstMenu: string | undefined;
  for (const [qi, q] of questions.entries()) {
    const n = questions.length > 1 ? ` **Question ${qi + 1} of ${questions.length}**\n` : " ";
    // Owner 2026-10-23: {label, description} options show the description on the next line.
    const desc = (oi: number) => (q.descriptions?.[oi] ? `\n   ↳ *${q.descriptions[oi]!.replace(/[*_`]/g, "")}*` : "");
    const list = q.options.map((o, oi) => `${NUM[oi] ?? `**${oi + 1}.**`} ${isOtherOption(o) ? "✏️ Other (type or dictate a reply)" : o}${q.recommended === oi ? " **⭐ (Recommended)**" : ""}${desc(oi)}`).join("\n");
    const hint = q.multi ? "\n*Tap all that apply (✏️ adds a note), then ✅ Done. Or type or dictate a reply.*" : "\n*Tap a number (✏️ opens a text box), or type or dictate a reply.*";
    // Owner 2026-10-23: a menu that names a pending approval links to the message with its Approve button.
    const approve = approvals.pendingLinks([q.question, ...q.options, ...(q.descriptions ?? [])].join("\n"))
      .map((l) => `\n🔐 Approve button for \`${l.id}\`: ${l.url}`).join("");
    const text = `❓${n}${q.question}\n\n${list}\n${approve}${hint}`;
    // Owner 2026-10-22: never cut a question or option off. A question longer than one Discord message
    // is split; the number buttons ride on the last part.
    const parts = prepareOutbound(text).messages.map((m) => m.content).filter(Boolean);
    if (!parts.length) parts.push(text.slice(0, 1900));
    for (const [pi, content] of parts.entries()) {
      const last = pi === parts.length - 1;
      const rows = last ? askRows(set.setId, qi, q) : [];
      const destroyCardId = last && answerIds?.length === 1 && CARD_ID_RE.test(answerIds[0]!) && answerIds[0]!.length <= 86 ? answerIds[0]! : null;
      const components = last ? (destroyCardId && rows.length < 5 ? [...rows, cardDestroyRow(destroyCardId)] : rows) : undefined;
      const sent = await target.send({ content, ...(pi === 0 ? reply : {}), ...(components ? { components } : {}), ...QUIET }).catch((e: Error) => e);
      if (sent instanceof Error) {
        // Review F10: the questions channel refused the first part: drop the empty set and post in the channel that
        // asked (the relay), so no question is lost. Works for a target moved here or by the caller (sendText, Ask
        // again). Other failures keep the old behaviour (throw).
        const back = menuFallback({ stay, sentAny: !!lastQ, relay, targetId: target.id });
        const ch = back ? await privateChannel(back).catch(() => null) : null;
        if (!ch) throw sent;
        log(`ask ${set.setId}: questions channel send failed (${sent.message}); the menu goes to ${back}`);
        asks.close([set.setId]);
        if (rec) sink!.asks.splice(sink!.asks.indexOf(rec), 1);
        return sendQuestions(ch, questions, sink, relay?.messageId, answerIds, undefined, true);
      }
      lastQ = own(sent);
      sink?.messages.push(lastQ);
      asks.recordPart(set.setId, lastQ.id);
    }
    if (lastQ) asks.recordMessage(set.setId, qi, lastQ.id);
    if (qi === 0) firstMenu = lastQ?.id;
    if (rec && lastQ) rec.menus[qi] = lastQ;
  }
  // Owner 2026-10-30: one ntfy push per new ask menu (in addition to Discord).
  if (lastQ) {
    const askSummary = questions.length === 1
      ? questions[0]!.question
      : questions.map((q) => `- ${q.question}`).join("\n");
    ownerNtfy(`ask:${set.setId}`, "input", askSummary, firstMenu ? `https://discord.com/channels/${GUILD_ID}/${target.id}/${firstMenu}` : lastQ.url, { log });
  }

  // Owner 2026-11-04 (card fm-asks-in-job-channels): a menu in a job channel or stack thread sends FIRSTMATE one silent line.
  const linkParent = target.isThread() ? target.parentId : null;
  const jobCh = needsAskLink({
    channelId: target.id,
    firstmateId: FIRSTMATE_CHANNEL_ID,
    dm: target.isDMBased(),
    detached: DETACHED_CHANNEL_IDS.has(target.id) || (!!linkParent && DETACHED_CHANNEL_IDS.has(linkParent)),
    stackThread: Object.values(stackRouter.tracker.threads).includes(target.id),
    mirrorChannelId: mirror.resolve(target.id, linkParent).entry?.channelId,
  });
  if (lastQ && jobCh) {
    const url = firstMenu ? `https://discord.com/channels/${GUILD_ID}/${target.id}/${firstMenu}` : lastQ.url;
    // The question text is raw here (extractAsk runs before the outbound privacy filter): redact the title.
    const title = redactKnownSecrets(redact(questions[0]?.question ?? "").text).text;
    const fm = await privateChannel(FIRSTMATE_CHANNEL_ID).catch(() => null);
    const ptr = await fm?.send({ content: askLinkLine(target.id, title, url), flags: 4 | 4096, allowedMentions: { parse: [] } }).catch((e: Error) => void log(`ask link post: ${e.message}`));
    if (ptr) asks.recordPointer(set.setId, ptr.channelId, ptr.id); // card delete-answered-pointers
  }
  return lastQ;
}

// ---------------------------------------------------------------------------------------------------------------
// Card autogrind-auto-decider (owner 2026-11-19): ask sets with no hard gate get no menu; the bot answers them.

const AUTODEC_SWITCH_PREFIX = "autodec-switch:";
const decisions = new DecisionLog(STATE_DIR);
/** This many reversals (decisions) within 24 h turn the auto-decider off (fail-closed safety valve). */
const AUTO_TRIP = 3;
/** A question auto-decided before and asked again within this time goes to the owner (the asker is stuck). */
const AUTO_REPEAT_MS = 24 * 3600_000;

const redactLine = (s: string) => redactKnownSecrets(redact(s).text).text;

function reverseRow(id: string, disabled = false): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${AUTODEC_PREFIX}${id}`).setLabel("Reverse").setEmoji("↩️").setStyle(ButtonStyle.Secondary).setDisabled(disabled),
  );
}

/** The card's `risk` field, "" when it has none; null when items.json cannot be read (fail-closed). */
function cardRisk(card: string): string | null {
  const items = readItems(process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json"));
  if (!items) return null;
  const it = items.find((x) => x.id === card) as (Record<string, unknown> | undefined);
  return typeof it?.risk === "string" ? it.risk : "";
}

/**
 * Classify the set; when it has no hard gate, post one 🤖 line (with ↩️ Reverse) where its menu would go, record the
 * answers (answerVia "auto"), log them and hand the answer turn to the session. Returns the 🤖 line, or null when the
 * set goes to the owner as a menu (or the line could not be posted: the menu path then runs as before).
 */
async function autoDecide(home: { target: SendableChannels; replyToId?: string; relay?: AskRelay }, questions: AskQuestion[], prose: string, sink: SendSink | undefined, answerIds: string[]): Promise<Message | null> {
  const card = sink?.card;
  const risk = card ? cardRisk(card) : "";
  const now = Date.now();
  const allDecisions = decisions.all();
  const recent = allDecisions.filter((e) => e.kind !== "owner" && !e.reversedAt && now - e.at < AUTO_REPEAT_MS);
  const same = (e: DecisionEntry, q: AskQuestion) => e.key === questionKey(q.question) && (card ? e.card === card : e.channelId === home.target.id);
  const v = classifySet(questions, {
    // Only a real `true` turns it on (a string "false" in config.json must not count as on).
    off: CONFIG.features.autoDecide !== true || decisions.off(),
    cardRisk: risk ?? undefined,
    cardUnknown: risk === null,
    prose,
    burst: recent.filter((e) => e.channelId === home.target.id && now - e.at < 3600_000).length >= AUTO_BURST,
    delegatedBefore: (q) => recent.some((e) => e.kind === "delegate" && same(e, q)),
  });
  // Canonical 24h repeat-loop & hourly burst guard (src/runtime/auto-decider-runtime.ts).
  const repeatChecks = v.owner
    ? []
    : questions.map((q, qi) => {
        const d = v.verdicts[qi]!;
        const plannedChoice = d.kind === "pick" ? q.options[d.index!]! : undefined;
        const qKey = questionKey(q.question);
        const counts = countPriorAutoDecisions(allDecisions, {
          now,
          channelId: home.target.id,
          cardId: card,
          questionKey: qKey,
          choice: plannedChoice,
        });
        const evalRes = evaluateAutoRepeat({
          priorAutoCount: counts.priorAutoCount,
          sameChoiceWithin24h: counts.sameChoiceWithin24h,
          burstCount: counts.burstCount,
          burstLimit: AUTO_BURST,
          channelId: home.target.id,
          cardId: card,
          questionKey: qKey,
          choice: plannedChoice,
          hub: turboHub,
        });
        const priorEntry = counts.latestMatch ? allDecisions.find((e) => e === counts.latestMatch) : undefined;
        return { q, qi, qKey, plannedChoice, counts, evalRes, priorEntry };
      });
  const escalated = repeatChecks.find((c) => c.evalRes.action === "escalate_owner");
  const warnOnceAll = repeatChecks.length > 0 && repeatChecks.every((c) => c.evalRes.action === "warn_once_and_record" && c.priorEntry);
  const autoRepeatCount = warnOnceAll
    ? 1
    : repeatChecks.reduce((max, c) => Math.max(max, c.counts.priorAutoCount), 0);
  const askActorId = `ask:auto:${home.target.id}:${now.toString(36)}:${Math.random().toString(36).slice(2, 5)}`;
  const askActor = botMachines.spawnAskApproval(askActorId, {
    input: {
      setId: askActorId,
      channelId: home.target.id,
      cardId: card ?? null,
      isHardGate: v.owner,
      autoRepeatCount,
      fmGuardProtected: home.target.id === FIRSTMATE_CHANNEL_ID,
    },
  });
  try {
  askActor.send({
    type: "OPEN",
    setId: askActorId,
    channelId: home.target.id,
    cardId: card ?? null,
    isHardGate: v.owner,
    autoRepeatCount,
    fmGuardProtected: home.target.id === FIRSTMATE_CHANNEL_ID,
  });
  if (v.owner) {
    askActor.send({ type: "ROUTE_AWAITING_OWNER" });
    log(`auto-decide: owner menu (${v.why})${card ? ` card ${card}` : ""}`);
    decisions.append({ id: `o-${now}`, at: now, channelId: home.target.id, ...(card ? { card } : {}), kind: "owner", question: questions.map((q) => q.question).join(" / ").slice(0, 500), choice: "", why: v.why, ...(v.gate ? { gate: v.gate } : {}), ...(v.hit ? { hit: v.hit } : {}) });
    return null;
  }
  if (escalated) {
    askActor.send({ type: "ROUTE_AWAITING_OWNER" });
    turboWarn(
      { file: "src/main.ts", fn: "autoDecide", channelId: home.target.id, cardId: card, label: "auto-decide-repeat-escalate" },
      "autoRepeatEscalation",
      {
        reason: escalated.evalRes.reason,
        priorAutoCount: escalated.counts.priorAutoCount,
        burstCount: escalated.counts.burstCount,
        question: escalated.q.question.slice(0, 160),
      },
      "escalating repeated auto-decision to interactive owner menu",
    );
    log(`auto-decide: escalating repeat loop to owner menu (${escalated.evalRes.reason})${card ? ` card ${card}` : ""}`);
    decisions.append({
      id: `o-${now}`,
      at: now,
      channelId: home.target.id,
      ...(card ? { card } : {}),
      kind: "owner",
      question: questions.map((q) => q.question).join(" / ").slice(0, 500),
      choice: "",
      why: `repeat-escalated: ${escalated.evalRes.reason}`,
    });
    return null;
  }
  askActor.send({ type: "ROUTE_AUTO_DECIDE" });
  if (warnOnceAll) {
    const urlOf = (e: DecisionEntry) => (e.messageId ? `https://discord.com/channels/${GUILD_ID}/${e.channelId}/${e.messageId}` : "");
    const text = repeatChecks.map((c) => `🤖 already auto-decided: **${c.priorEntry!.choice.slice(0, 200)}**${urlOf(c.priorEntry!) ? ` (${urlOf(c.priorEntry!)})` : ""}`).join("\n");
    const again = await home.target.send({ content: redactLine(text).slice(0, 1990), ...QUIET }).catch((e: Error) => e);
    if (again instanceof Error) {
      askActor.send({ type: "AUTO_DECIDE_ESCALATE" });
      return null;
    }
    own(again);
    const warnSetId = `rw-${now}`;
    for (const c of repeatChecks) {
      decisions.append({
        id: warnSetId,
        at: now,
        channelId: home.target.id,
        ...(card ? { card } : {}),
        kind: "repeat-warn",
        question: c.q.question,
        questionId: c.q.id,
        options: c.q.options,
        choice: c.priorEntry!.choice,
        why: c.evalRes.reason,
        key: c.qKey,
        messageId: again.id,
      });
    }
    askActor.send({ type: "AUTO_DECIDE_COMPLETE", choice: repeatChecks[0]?.priorEntry?.choice });
    askActor.send({ type: "WARNED_ACCEPT_AUTO", choice: repeatChecks[0]?.priorEntry?.choice });
    askActor.send({ type: "CHROME_FINALIZED" });
    log(`auto-decide: one-time repeat warn recorded in ${home.target.id}; next repeat escalates to owner`);
    if (sink) {
      sink.messages.push(again);
      (sink.already ??= []).push(...repeatChecks.map((c) => ({ question: c.q.question, answer: [`🤖 auto-decided (not an owner answer): ${c.priorEntry!.choice}`], url: urlOf(c.priorEntry!) })));
      (sink.decided ??= []).push(...repeatChecks.map((c) => ({ setId: warnSetId, id: c.q.id, question: c.q.question, choice: c.priorEntry!.choice, kind: "pick" as const, url: again.url })));
    }
    return again;
  }
  const set = asks.create(home.target.id, questions, now, home.replyToId, home.relay);
  if (card) asks.setCard(set.setId, card);
  asks.recordAnswers(set.setId, answerIds);
  const answers: Record<string, string[]> = {};
  const items = questions.map((q, qi) => {
    const d = v.verdicts[qi]!;
    const pick = d.kind === "pick" ? q.options[d.index!]! : null;
    answers[q.id] = pick ? [pick] : [`Other: ${DELEGATE_NOTE}`];
    const why = pick ? (q.descriptions?.[d.index!] ? `${d.why} (${q.descriptions[d.index!]})` : d.why) : d.why;
    return { question: q.question, choice: pick ?? "🧭 back to the asker to decide", why };
  });
  const reply = home.replyToId ? { reply: { messageReference: home.replyToId, failIfNotExists: false } } : {};
  const line = await home.target.send({ content: redactLine(decidedLine(items)), components: [reverseRow(set.setId)], ...reply, ...QUIET }).catch((e: Error) => e);
  if (line instanceof Error) {
    log(`auto-decide: 🤖 line failed in ${home.target.id} (${line.message}); posting the menu instead`);
    asks.cancel(set.setId);
    askActor.send({ type: "AUTO_DECIDE_ESCALATE" });
    return null;
  }
  own(line);
  asks.recordPart(set.setId, line.id);
  questions.forEach((_q, qi) => asks.recordMessage(set.setId, qi, line.id));
  const closed = asks.answerAuto(set.setId, answers);
  questions.forEach((q, qi) => decisions.append({ id: set.setId, at: now, channelId: home.target.id, ...(card ? { card } : {}), kind: v.verdicts[qi]!.kind === "pick" ? "pick" : "delegate", question: q.question, questionId: q.id, options: q.options, choice: items[qi]!.choice, why: items[qi]!.why, key: questionKey(q.question), messageId: line.id }));
  askActor.send({ type: "AUTO_DECIDE_COMPLETE", choice: items[0]?.choice });
  if (askActor.getSnapshot().matches("repeatWarned")) {
    askActor.send({ type: "WARNED_ACCEPT_AUTO", choice: items[0]?.choice });
  }
  askActor.send({ type: "CHROME_FINALIZED" });
  log(`auto-decide ${set.setId}: ${items.map((it) => it.choice).join(" | ")}${card ? ` (card ${card})` : ""}`);
  if (sink) {
    sink.messages.push(line);
    sink.asks.push({ setId: set.setId, questions, menus: questions.map(() => line) });
    (sink.decided ??= []).push(...questions.map((q, qi) => ({ setId: set.setId, id: q.id, question: q.question, choice: items[qi]!.choice, kind: v.verdicts[qi]!.kind, url: line.url })));
  }
  if (closed) void deliverAutoTurn(set.setId, line);
  return line;
  } finally {
    askActor.stop();
  }
}

/** Hand an auto-decided set's answer turn to the session that asked (same path as a button tap). */
async function deliverAutoTurn(setId: string, line: Message): Promise<void> {
  const c = asks.closedSet(setId);
  if (!c?.answers || c.autoTurn !== "pending") return;
  try {
    const resolved = await answerAnchor(setId, line, c.questions[0]?.question ?? "");
    // The turn's message (a relay note or the FIRSTMATE source) is logged too: fm --owner-answer refuses it.
    if (resolved.anchor.id !== line.id) decisions.addMessage(setId, resolved.anchor.id);
    asks.markAutoTurnSent(setId);
    log(`auto-decide ${setId}: answer turn sent`);
    await handle(resolved.anchor, { authorId: OWNER_ID, text: `${answersText({ questions: c.questions, answers: c.answers }, true)}\n(auto set ${setId})`, menuIds: [line.id], auto: true, ...relayedTurnMeta(resolved, c.card) });
  } catch (e) {
    asks.markAutoTurnSent(setId, false); // resent at the next start
    log(`auto-decide ${setId}: answer turn failed: ${(e as Error).message}`);
  }
}

/** At start: hand over auto answer turns a restart interrupted (closed within the last hour, turn still pending). */
async function resendAutoTurns(): Promise<void> {
  for (const c of asks.pendingAutoTurns()) {
    const mid = c.messageIds?.["0"];
    const ch = mid ? await client.channels.fetch(c.channelId).catch(() => null) : null;
    const msg = ch && "messages" in ch ? await ch.messages.fetch(mid!).catch(() => null) : null;
    if (msg) await deliverAutoTurn(c.setId, msg);
    else log(`auto-decide ${c.setId}: pending turn, but its 🤖 line is gone`);
  }
}

/** /post `decided` (a session decided a question itself): post the 🤖 line with ↩️ Reverse and log it. */
async function postSessionDecision(channelId: string, d: SessionDecision, card?: string): Promise<{ id: string; url: string } | { error: string; why: string }> {
  // Same set context as autoDecide (review): kill switch and the card's risk keep the decision with the owner.
  const risk = card ? cardRisk(card) : "";
  const v = classifyDecision(d, {
    off: CONFIG.features.autoDecide !== true || decisions.off(),
    cardRisk: risk ?? undefined,
    cardUnknown: risk === null,
    channelId,
    cardId: card,
  });
  if (v.owner) return { error: "owner-decision", why: `${v.why}: post an ask block for the owner instead` };
  const ch = await client.channels.fetch(channelId).catch(() => null);
  if (!ch?.isSendable()) throw new Error("channel not sendable");
  const id = `d-${Date.now()}`;
  const msg = own(await ch.send({ content: redactLine(decidedLine([d])), components: [reverseRow(id)], ...QUIET }));
  decisions.append({ id, at: Date.now(), channelId: ch.id, ...(card ? { card } : {}), kind: "agent", question: d.question, options: d.options, choice: d.choice, why: d.why, sources: d.sources, key: questionKey(d.question), messageId: msg.id });
  log(`auto-decide ${id}: session decision logged in ${ch.id}${card ? ` (card ${card})` : ""}`);
  return { id: msg.id, url: msg.url };
}

/**
 * ↩️ Reverse (owner only): the original questions come back as a normal owner menu (same channel, card and relay;
 * the decider does not run on it), the auto answer is forgotten (it no longer counts as "already answered"), the
 * log marks the reversal and the session gets one notice turn.
 */
async function handleAutoReverse(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID || i.message.author.id !== client.user?.id) return void (await i.reply({ content: "Only the owner can do this.", flags: MessageFlags.Ephemeral }));
  const id = i.customId.slice(AUTODEC_PREFIX.length);
  const entries = decisions.forSet(id).filter((e) => e.kind !== "owner" && !e.reversedAt);
  if (!entries.length) return void (await clearStaleButtonTap(i, { notice: "Already reversed (or unknown)." }));
  if (!i.channel?.isSendable()) return void (await i.reply({ content: "Cannot post a fresh menu in this channel.", flags: MessageFlags.Ephemeral }));
  // Review: mark first (a second quick tap finds nothing to reverse), then acknowledge before any slow call.
  decisions.markReversed(id);
  await i.deferUpdate();
  const c = asks.closedSet(id);
  const card = c?.card ?? entries[0]!.card;
  const questions: AskQuestion[] = c?.questions ?? entries.map((e, n) => ({ id: `rev${n + 1}`, question: e.question, options: [...(e.options?.length ? e.options : [`Keep: ${e.choice}`]).filter((o) => !isOtherOption(o)), "✏️ Other (type or dictate a reply)"], multi: false }));
  // The notice turn goes where the answer turn went (relay first), so resolve the anchor before the set is forgotten.
  const resolved = await answerAnchor(c ? id : undefined, i.message, questions[0]?.question ?? "");
  if (c) {
    asks.forgetClosed(id);
    for (const p of c.pointers ?? []) void deletePointer(p, id);
  }
  // Safety valve (review): AUTO_TRIP reversals within 24 h turn the auto-decider off until the owner turns it on again.
  const day = Date.now() - 24 * 3600_000;
  const tripped = new Set(decisions.all().filter((e) => e.reversedAt && e.reversedAt > day).map((e) => e.id)).size >= AUTO_TRIP && !decisions.off();
  if (tripped) {
    decisions.setOff(true);
    log(`auto-decide: OFF after ${AUTO_TRIP} reversals in 24 h`);
  }
  const offLine = tripped ? `\n⏸️ ${AUTO_TRIP} reversals in 24 h: the auto-decider is now OFF (every question comes to you). Turn it on again with the button.` : "";
  await i.editReply({ content: `${i.message.content}\n\n↩️ Reversed by the owner: the menu is below.${offLine}`.slice(0, 2000), components: tripped ? [switchRow(true)] : [] });
  log(`auto-decide ${id}: reversed by the owner`);
  const sink: SendSink = { messages: [], asks: [], ...(card ? { card } : {}) };
  await sendQuestions(i.channel, questions, sink, c?.sourceId, [], c?.relay);
  // Card decided-line-reverse-button (owner 2026-11-25): the card goes back to waiting on the new menu (q first: fm
  // refuses an owner action without a live menu link).
  const menuUrl = sink.asks[0]?.menus[0]?.url ?? sink.messages[0]?.url;
  if (card && menuUrl) {
    for (const argv of [["q", card, menuUrl], ["set", card, "waiting", "↩️ owner reversed the auto-decision", "--action", "Pick in the reversed menu"]])
      await execFileAsync(FM_BIN, argv, { timeout: 10_000 }).catch((e: Error) => log(`auto-decide ${id}: fm ${argv[0]} failed: ${e.message.slice(0, 200)}`));
    needsYou?.schedule(1_000);
  }
  const list = entries.map((e) => `- ${e.question} → ${e.choice}`).join("\n");
  await handle(resolved.anchor, { authorId: OWNER_ID, text: `[The owner reversed the auto-decision below (↩️ Reverse). If you already acted on it, undo that where you can, then wait for the owner's pick in the new menu.]\n${list}`, auto: true, noMarkQueued: true, ...relayedTurnMeta(resolved, card) });
}

/** Daily digest (first tick at or after 09:00 local): decisions since the last digest, silent, in FIRSTMATE. */
async function autoDecideDigest(): Promise<void> {
  if (!client.isReady() || !FIRSTMATE_CHANNEL_ID) return;
  const now = Date.now();
  const last = decisions.digestAt();
  if (!digestDue(now, last)) return;
  const since = last ?? now - 24 * 3600_000;
  const text = digestText(decisions.all(), since, GUILD_ID);
  decisions.setDigestAt(now);
  const fm = await privateChannel(FIRSTMATE_CHANNEL_ID).catch(() => null);
  // Card backlog-burndown-autodecide (owner 2026-11-20): one burn-down line per day, posted with the digest (also on
  // days without decisions). Unreadable items.json: no line, the size baseline stays.
  const items = readItems(process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json"));
  if (items) {
    const bd = burndownLine(items as BurndownCard[], decisions.burndownSize(), since, now);
    await fm?.send({ content: redactLine(bd.text), ...QUIET }).then(
      () => decisions.setBurndownSize(bd.size),
      (e: Error) => log(`burn-down line: ${e.message}`),
    );
  }
  if (!text) return;
  const off = decisions.off() || CONFIG.features.autoDecide !== true;
  await fm?.send({ content: redactLine(`${text}\n-# Auto-decider is ${off ? "OFF" : "ON"}.`), components: [switchRow(off)], ...QUIET }).catch((e: Error) => log(`auto-decide digest: ${e.message}`));
  log("auto-decide: daily digest posted");
}

function switchRow(off: boolean): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    off
      ? new ButtonBuilder().setCustomId(`${AUTODEC_SWITCH_PREFIX}on`).setLabel("Turn auto-decider on").setEmoji("▶️").setStyle(ButtonStyle.Secondary)
      : new ButtonBuilder().setCustomId(`${AUTODEC_SWITCH_PREFIX}off`).setLabel("Turn auto-decider off").setEmoji("⏸️").setStyle(ButtonStyle.Secondary),
  );
}

async function handleAutoSwitch(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) return void (await i.reply({ content: "Only the owner can do this.", flags: MessageFlags.Ephemeral }));
  const off = i.customId.endsWith(":off");
  decisions.setOff(off);
  log(`auto-decide: turned ${off ? "OFF" : "ON"} by the owner`);
  await i.update({ content: `${i.message.content.replace(/\n-# Auto-decider is (?:ON|OFF)\.$/, "")}\n-# Auto-decider is ${off ? "OFF: every question goes to you" : "ON"}.`.slice(0, 2000), components: [switchRow(off)] });
}

/** Reply for a button/modal of an unknown (expired) set; quotes the question if the message still has it. */
function expiredReply(content: string | undefined): string {
  const lines = (content ?? "").split("\n").map((l) => l.replace(/^❓/, "").replace(/\*\*Question \d+ of \d+\*\*/, "").trim());
  const q = lines.find(Boolean);
  return q ? `This question expired or is no longer open.\n> ${q.slice(0, 300)}` : "This question expired or is no longer open.";
}

/**
 * Owner 2026-10-16: a tap on a menu the bot no longer knows (lost in a restart) goes to the agent as the
 * owner's typed answer, recovered from the message text. Falls back to the expired reply if unreadable.
 */
/**
 * Owner 2026-10-23 (Discord UX item 3): taps on the questions of one unknown set within 60 s go to the agent
 * as ONE turn, with a header that says why the menu was not open (expired, closed, or lost in a restart).
 */
const lostTaps = new TapBatcher<{ msg: Message; authorId: string; kind: LateKind; ageMs?: number }>((key, lines, items) => {
  const first = items[0]!;
  log(`ask: ${lines.length} tap(s) on ${first.kind} menu set ${key}; sending them as one owner turn`);
  // Card fm-asks-never-in-firstmate: a moved FIRSTMATE menu's late taps go back to FIRSTMATE too (menuIds stay the menus).
  const question = asks.closedSet(key)?.questions[0]?.question ?? "";
  void answerAnchor(key, first.msg, question)
    .then((resolved) => handle(resolved.anchor, { authorId: first.authorId, text: [lateHeader(first.kind, first.ageMs), ...lines].join("\n"), menuIds: [...new Set(items.map((x) => x.msg.id))], ...relayedTurnMeta(resolved) }))
    .catch((e) => log(`lost-tap handle: ${(e as Error).message}`));
});

async function useLostTap(i: ButtonInteraction | ModalSubmitInteraction, pick: number | null, typed?: string): Promise<void> {
  const line = i.message ? recoverLine(i.message.content, pick, typed) : null;
  if (!line || !i.message) {
    const opts = { notice: expiredReply(i.message?.content), line: JANITOR_LINES.ask, keepKept: true };
    if (i.isButton()) await clearStaleButtonTap(i, opts);
    else await clearStaleModalTap(i, opts);
    return;
  }
  // Card deny-button: a lost menu's ⛔ Deny tap still reads as a denial.
  const deniedTap = i.isButton() && "label" in i.component && /⛔ Deny/.test(i.component.label ?? "");
  const shown = typed ? formatCustomAnswer(typed) : `**${(pick ?? 0) + 1}**`;
  const lostUpd = pickedUpdate(i.message.content, deniedTap ? `⛔ **Denied** (${(pick ?? 0) + 1})` : `✅ ${shown}`);
  if (i.isButton()) await i.update({ content: lostUpd.content, components: [] });
  else {
    await i.deferUpdate();
    await i.message.edit({ content: lostUpd.content, components: [] });
  }
  await sendPickedExtras(i.message, lostUpd);
  const m = i.customId.match(/ask:([a-z0-9]+):(\d+)/);
  const setId = m?.[1] ?? `msg-${i.message.id}`;
  const late = (m ? asks.lateKind(setId) : null) ?? { kind: "lost" as const };
  // Card noreask-clarify: the late tap's own input decides the clarify flag (the batched late turn carries no text).
  // A ✏️ text that asks back or defers keeps the question open; a pick ("2") or a real answer clears the flag.
  asks.markAnswered([i.message.id], "late", Date.now(), typed ?? String((pick ?? 0) + 1));
  lostTaps.add(setId, menuTotal(i.message.content), m?.[2] ?? i.message.id, line, { msg: i.message, authorId: i.user.id, kind: late.kind, ageMs: late.ageMs });
}

/**
 * Card open-question-needsyou (owner 2026-11-10): the Needs-you audit closes stale menus (done card, or no card after
 * STALE_MENU_MS) instead of posting 🧹 warnings. Buttons go, one closing line is added; the pointer sweep then drops
 * their FIRSTMATE pointers (a closed set's pointers are stale).
 */
async function closeStaleMenus(setIds: string[], reason?: "answered"): Promise<string[]> {
  // The owner may have answered (or started to: multi-select picks, an "Other" note) since the audit loaded asks.json:
  // close only sets still open with no answer and no input in progress.
  const any = (r?: object) => Object.keys(r ?? {}).length > 0;
  const open = new Set(asks.openSets().filter((x) => !x.answered && !any(x.responded) && !any(x.clarify) && !any(x.pending) && !any(x.notes) && !Object.values(x.answers ?? {}).some((v) => v.length)).map((x) => x.setId));
  const done = asks.close(setIds.filter((id) => open.has(id)), "closed");
  // Card fm-ask-close-and-stale-host: reason "answered" = the owner answered the same decision in another menu of the
  // card (needsyou.ts supersededSets).
  await stripClosedMenus(done, reason === "answered" ? "-# ⌛ Closed: you answered this in another menu." : "-# ⌛ Closed: its job is done or gone (no live card).");
  if (done.length) {
    log(`needs-you audit closed ${reason === "answered" ? "superseded (answered elsewhere)" : "stale"} menus: ${done.join(", ")}`);
    onOwnerStepChanged();
  }
  // Card delete-answered-pointers: their pointer lines go (delayed like the other callers: a pass already running would
  // not see these sets).
  if (done.length) setTimeout(() => void deleteStalePointers(), 1_500);
  return done;
}

/**
 * The menus of sets just closed (AskStore.close) lose their buttons and get one closing line. Used by the needs-you
 * audit and by POST /asks/close (card ux-button-janitor: that path closed sets without editing their menus).
 */
async function stripClosedMenus(setIds: string[], line: string): Promise<void> {
  for (const id of setIds) {
    const c = asks.closedSet(id);
    const ch = c && client.isReady() ? await privateChannel(c.channelId) : null;
    if (!c || !ch || !("messages" in ch)) continue;
    for (const mid of Object.values(c.messageIds ?? {})) {
      const msg = await ch.messages.fetch(mid).catch(() => null);
      if (!msg || !hasLiveButtons(msg)) continue;
      // Card ux-one-menu-per-card: a menu moved meanwhile already shows its link line (edits to one message run in order).
      if (asks.closedSet(id)?.moved?.[mid]) continue;
      await editReopening(ch.isThread() ? ch : {}, () => msg.edit({ content: withLine(msg.content, line), components: [] }), (m) => log(`close menu ${mid}: ${m}`));
    }
  }
}

/** Card discord-closed-menu-reply: remove every message of a closed menu (a job's own test menu) and record it. */
async function deleteClosedMenu(setId: string): Promise<void> {
  const c = asks.closedSet(setId);
  const ch = c && client.isReady() ? await privateChannel(c.channelId) : null;
  if (!c || !ch || !("messages" in ch)) return;
  for (const mid of new Set([...(c.partIds ?? []), ...Object.values(c.messageIds ?? {})])) {
    const m = await ch.messages.fetch(mid).catch(() => null);
    if (m) await m.delete().catch((e: Error) => log(`test menu delete ${mid}: ${e.message}`));
  }
  asks.markDeleted(setId);
  log(`ask ${setId}: test menu deleted after close by request`);
}

/** What /post tells a job whose question was not posted because its menu is still open (card ux-one-menu-per-card). */
const STILL_OPEN_HINT =
  "Not posted: the same question is still open at the stillOpen link (this post links it). A different decision: post again starting with 'New question (not the earlier menu):'.";

/**
 * Card ux-one-menu-per-card: one old menu message becomes one link line to the newer menu, without buttons; a
 * single-question set's leading parts go (a multi-question set's parts are not kept per question and stay). The caller
 * marks the move first (asks.markMoved): a stripClosedMenus edit still running then skips this message.
 */
async function editMovedMenu(m: MenuMove, url: string): Promise<void> {
  const c = asks.closedSet(m.setId);
  const ch = c && client.isReady() ? await privateChannel(c.channelId) : null;
  if (!c || !ch || !("messages" in ch)) return;
  const msg = await ch.messages.fetch(m.messageId).catch(() => null);
  if (msg) await msg.edit({ content: movedLine(url), components: [] }).catch((e: Error) => log(`move menu ${m.messageId}: ${e.message}`));
  const parts = c.questions.length === 1 ? (c.partIds ?? []).filter((p) => p !== m.messageId) : [];
  for (const p of parts) await ch.messages.delete(p).catch((e: Error) => log(`move menu part ${p}: ${e.message}`));
  log(`ask: one menu per card: ${m.setId} menu ${m.messageId} in ${c.channelId} moved to ${url} (score ${m.score.toFixed(2)})`);
}

/**
 * Card ux-one-menu-per-card: the job closed its menu and posts the question again here: the old menus link the new one.
 * `menus`: this post's menu messages by question index (sendQuestions' sink record). An old menu answered, cancelled,
 * deleted or moved while the new menu was being sent stays as it is (stillMovable).
 */
async function moveOldMenus(moves: MenuMove[], newMenu: Message, menus: Message[], questions: AskQuestion[]): Promise<void> {
  const live = moves.filter((m) => stillMovable(asks.closedSet(m.setId), m.messageId));
  const urls = live.map((m) => menuUrl(GUILD_ID, newMenu.channelId, (menus[questions.indexOf(m.question)] ?? newMenu).id));
  for (const [i, m] of live.entries()) asks.markMoved(m.setId, m.messageId, urls[i]!);
  for (const [i, m] of live.entries()) await editMovedMenu(m, urls[i]!);
}

/**
 * Card ux-button-janitor (owner 2026-11-12, UX audit group F): at startup and every hour, buttons go from closed
 * menus, approvals no longer pending and secret forms no longer open. Message ids come from the bot's own records
 * (asks.json, approvals/posted, secret-forms.json); src/buttonjanitor.ts decides, this only reaches Discord.
 */
const BUTTON_JANITOR_FILE = join(STATE_DIR, "button-janitor.json");
const STACK_JOBS_FILE = join(STATE_DIR, "stack-jobs.json");
let buttonJanitorBusy = false;
function liveRigPanesSnapshot(): ReadonlySet<string> | null {
  const snap = herdrSnapshot();
  return snap ? new Set(snap.panes.map((p) => p.pane_id)) : null;
}
async function buttonJanitor(): Promise<void> {
  if (!client.isReady() || buttonJanitorBusy) return;
  buttonJanitorBusy = true;
  const openIds = () => new Set(asks.openSets().flatMap((s) => [...Object.values(s.messageIds ?? {}), ...(s.partIds ?? [])]));
  const stackJobs = readStackJobs(STACK_JOBS_FILE);
  const stackJobsById = new Map<string, StackJobRecord>(stackJobs.map((j) => [j.messageId, j]));
  const liveRigPanes = stackJobs.length ? liveRigPanesSnapshot() : null;
  try {
    await runButtonJanitor(
      BUTTON_JANITOR_FILE,
      (done) => ({
        closedSets: asks.closedSets(),
        openMessageIds: openIds(),
        posted: listPosted(approvals.dir),
        isPending: (id) => approvals.isPending(id),
        secretForms: readSecretForms(SECRET_FORMS_FILE),
        liveForms: new Set([...secretDrops.waitingMessageIds(), ...secretPickups.waitingMessageIds()]),
        stackJobs,
        isStackJobLive: (j) => isStackJobLive(j, liveRigPanes),
        done,
      }),
      {
        fetch: async (t) => {
          const raw = await client.channels.fetch(t.channelId).catch(goneOrRetry);
          if (raw === "gone") return "gone";
          const ch = raw ? await privateChannel(t.channelId) : null;
          if (!ch || !("messages" in ch)) return null;
          // A snapshot, not the cached Message: discord.js patches the cached object in place on the next fetch, so
          // the janitor's second read before the edit could not see a change otherwise.
          return ch.messages.fetch({ message: t.messageId, force: true }).then((m) => ({ content: m.content, components: m.components.map((c) => c.toJSON()) }), goneOrRetry);
        },
        edit: async (t, content, components) => {
          const ch = await privateChannel(t.channelId);
          if (!ch || !("messages" in ch)) return false;
          // The kept rows are Discord's own component JSON read back from this message (see strippedRows).
          const rows = components as APIActionRowComponent<APIComponentInMessageActionRow>[];
          // An archived thread refuses the edit (50083): editReopening opens it, edits, and archives it again.
          return editReopening(ch.isThread() ? ch : {}, () => ch.messages.edit(t.messageId, { content, components: rows }), (m) => log(`button janitor ${t.kind} ${t.messageId}: ${m}`));
        },
        stillStale: (t) => {
          if (t.kind === "ask") return !openIds().has(t.messageId);
          if (t.kind === "approval") return !approvals.isPending(t.ref);
          if (t.kind === "stack-job") {
            const sj = stackJobsById.get(t.messageId);
            return sj ? !isStackJobLive(sj, liveRigPanesSnapshot()) : false;
          }
          return !secretDrops.waitingMessageIds().includes(t.messageId) && !secretPickups.waitingMessageIds().includes(t.messageId);
        },
      },
      log,
    );
  } catch (e) {
    log(`button janitor: ${(e as Error).message}`);
  } finally {
    buttonJanitorBusy = false;
  }
}

/** Fast sweep triggered from mirror sync only when tracked `/stack-job` panes have exited (zero idle work). */
async function sweepEndedStackJobs(): Promise<void> {
  if (!client.isReady() || buttonJanitorBusy) return;
  const jobs = readStackJobs(STACK_JOBS_FILE);
  if (!jobs.length) return;
  const state = readJanitorState(BUTTON_JANITOR_FILE);
  const pending = jobs.filter((j) => !state.done.has(j.messageId) && (state.tries[j.messageId] ?? 0) === 0);
  if (!pending.length) return;
  const liveRigPanes = liveRigPanesSnapshot();
  if (!pending.some((j) => !isStackJobLive(j, liveRigPanes))) return;
  await buttonJanitor();
}

/** Edit the menus of expired sets to "⌛ Expired · 🔁 Ask again" (buttons replaced). Runs every 10 min. */
async function editExpiredMenus(): Promise<void> {
  if (!client.isReady()) return;
  for (const c of asks.unedited()) {
    const ch = await privateChannel(c.channelId);
    if (!ch || !("messages" in ch)) {
      // Channel deleted (10003) or unreachable: retry for 1 h, then hand off to buttonJanitor (bounded tries).
      if (Date.now() - c.closedAt >= 60 * 60_000) {
        asks.markEdited(c.setId);
        log(`ask ${c.setId}: expired; channel unreachable for 1 h, handed off to button janitor`);
      }
      continue;
    }
    let allOk = true;
    for (const mid of Object.values(c.messageIds ?? {})) {
      const msg = await ch.messages.fetch(mid).catch(goneOrRetry);
      if (msg === "gone") continue; // message deleted for good
      if (!msg) {
        allOk = false; // transient fetch failure: retry next pass
        continue;
      }
      // strippedRows returns null when already answered, disabled, or already converted to 🔁 Ask again (avoids duplicate lines on retry).
      if (!strippedRows(msg.components)) continue;
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`${ASK_AGAIN_PREFIX}${c.setId}`).setLabel("Ask again").setEmoji("🔁").setStyle(ButtonStyle.Secondary));
      const expiredLine = `⌛ Expired (asked ${shortAge(Date.now() - c.createdAt)}, not answered) · tap 🔁 Ask again for a fresh menu.`;
      const ok = await editReopening(
        ch.isThread() ? ch : {},
        () => msg.edit({ content: withLine(msg.content, expiredLine), components: [row] }),
        (m) => log(`expired menu ${mid}: ${m}`),
      );
      if (!ok) allOk = false;
    }
    // Retry transient failures on the next 10-min pass; after 1 h hand off to buttonJanitor (bounded JANITOR_MAX_TRIES).
    if (allOk || Date.now() - c.closedAt >= 60 * 60_000) {
      asks.markEdited(c.setId);
      log(`ask ${c.setId}: expired; ${allOk ? "menus edited to Ask again" : "handed off to button janitor after 1 h"}`);
    }
  }
}

async function handleAskAgain(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID || i.message.author.id !== client.user?.id) return void (await i.reply({ content: "Only the owner can do this.", flags: MessageFlags.Ephemeral }));
  const setId = i.customId.slice(ASK_AGAIN_PREFIX.length);
  const c = asks.closedSet(setId);
  const done = i.message.content.replace(/\n+⌛ Expired[^\n]*$/, "");
  if (!c || !i.channel?.isSendable()) {
    await i.update({ content: `${done}\n\n⌛ Expired. This menu can no longer be asked again; reply in text.`.slice(0, 2000), components: [] });
    return;
  }
  const oldPointers = c.pointers ?? [];
  asks.forgetClosed(setId);
  // Card delete-answered-pointers: the forgotten set's pointer lines go (the new menu posts its own).
  for (const p of oldPointers) void deletePointer(p, setId);
  await i.update({ content: `${done}\n\n🔁 Asked again below.`.slice(0, 2000), components: [] });
  // Other menus of the same set lose their Ask again button.
  for (const mid of Object.values(c.messageIds ?? {})) {
    if (mid === i.message.id) continue;
    const m = await i.channel.messages.fetch(mid).catch(() => null);
    if (m && hasLiveButtons(m)) await m.edit({ content: `${m.content.replace(/\n+⌛ Expired[^\n]*$/, "")}\n\n🔁 Asked again below.`.slice(0, 2000), components: [] }).catch(() => {});
  }
  log(`ask ${setId}: asked again by the owner`);
  await sendQuestions(i.channel, c.questions, undefined, c.sourceId, [], c.relay); // a moved menu keeps its relay
}

async function handleAskButton(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID || i.message.author.id !== client.user?.id) {
    await i.reply({ content: "Only the owner can answer.", flags: MessageFlags.Ephemeral });
    return;
  }
  const m = i.customId.match(/^(ask:[a-z0-9]+:\d+):(\d+|done|other)$/);
  if (!m) return;
  if (m[2] === "other") {
    const q0 = asks.question(m[1]!);
    if (!q0) {
      // Lost menu: still open the text box; the modal handler recovers the question from the message.
      const input = new TextInputBuilder().setCustomId("text").setLabel("Your answer").setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(4000);
      await i.showModal(new ModalBuilder().setCustomId(`askmodal:${m[1]}`).setTitle("Your answer").addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)));
      return;
    }
    const input = new TextInputBuilder().setCustomId("text").setLabel(q0.multi ? "Your note (sent with ✅ Done)" : "Your answer").setStyle(TextInputStyle.Paragraph).setRequired(!q0.multi).setMaxLength(4000);
    // Multi-select (card bot-ask-multi-other): the box edits the kept note; empty clears it.
    const prev = q0.multi ? asks.note(m[1]!) : "";
    if (prev) input.setValue(prev.slice(0, 4000));
    await i.showModal(new ModalBuilder().setCustomId(`askmodal:${m[1]}`).setTitle(shortLabel(q0.question, 45)).addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)));
    return;
  }
  const qid = m[1]!;
  const pick = m[2]!;
  const [, setId = "", qiStr = "0"] = qid.split(":");
  const q = asks.question(qid);
  if (!q) {
    if (pick === "done") await clearStaleButtonTap(i, { notice: expiredReply(i.message?.content), line: JANITOR_LINES.ask, keepKept: true });
    else await useLostTap(i, Number(pick));
    return;
  }
  let values: number[];
  let note = "";
  if (q.multi) {
    const sel = asks.picks(qid);
    if (pick !== "done") {
      const oi = Number(pick);
      sel.has(oi) ? sel.delete(oi) : sel.add(oi);
      asks.setPicks(qid, sel);
      await i.update({ components: askRows(setId, Number(qiStr), q, sel, asks.note(qid)) });
      return;
    }
    note = asks.note(qid);
    if (!sel.size && !note) {
      await i.reply({ content: "Pick at least one number first.", flags: MessageFlags.Ephemeral });
      return;
    }
    values = [...sel];
  } else values = [Number(pick)];
  const r = asks.answer(qid, values.map(String));
  if (typeof r === "object" && r) closeRepeatsOf(r.setId); else closeRepeatsOfQid(qid); // the store adds the pending note
  if (r === "unknown") {
    await useLostTap(i, values.length === 1 ? values[0]! : null);
    return;
  }
  // Card deny-button: a Deny press shows "⛔ Denied" and keeps the buttons, disabled; other picks drop them.
  const denied = isDenyPick(q, values);
  const upd = pickedUpdate(i.message.content, pickedLine(q, values, note));
  await i.update({ content: upd.content, components: denied ? askRows(setId, Number(qiStr), q, new Set(), "", { disabled: true }) : [] });
  await sendPickedExtras(i.message, upd);
  if (denied) log(`ask ${qid}: denied by the owner (Deny button)`);
  if (r === "partial") {
    void markQueued(responseRefs([i.message.id], []), { log }); // 📨 this question's card; the run waits for the rest
    return;
  }
  log(`ask ${r.setId}: all answered; sending as the owner's next turn`);
  const resolved = await answerAnchor(r.setId, i.message, r.questions[0]?.question ?? "");
  await handle(resolved.anchor, { authorId: i.user.id, text: answersText(r), menuIds: Object.values(r.messageIds ?? {}), ...relayedTurnMeta(resolved, r.card) });
}

async function handleAskModal(i: ModalSubmitInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) return;
  const qid = i.customId.slice("askmodal:".length);
  const text = i.fields.getTextInputValue("text");
  const q = asks.question(qid);
  // Owner 2026-11-03 (card bot-ask-multi-other): multi-select keeps the note with the picks; nothing is sent until ✅ Done.
  if (q?.multi && i.message) {
    if (asks.isAnswered(qid)) {
      await clearStaleModalTap(i, { notice: "This question is already answered.", keepKept: true });
      return;
    }
    asks.setNote(qid, text);
    const [, setId = "", qiStr = "0"] = qid.split(":");
    const note = asks.note(qid);
    await i.deferUpdate();
    await i.message.edit({ content: withNote(i.message.content, note), components: askRows(setId, Number(qiStr), q, asks.picks(qid), note) });
    return;
  }
  const ticked: string[] = [];
  const r = asks.answer(qid, ticked, Date.now(), text);
  if (typeof r === "object" && r) closeRepeatsOf(r.setId); else closeRepeatsOfQid(qid);
  if (r === "unknown" || !i.message) {
    await useLostTap(i, null, text);
    return;
  }
  await i.deferUpdate();
  const modalUpd = pickedUpdate(i.message.content, `✅ ${formatCustomAnswer(text)}`);
  await i.message.edit({ content: modalUpd.content, components: [] });
  await sendPickedExtras(i.message, modalUpd);
  if (r === "partial") {
    void markQueued(responseRefs([i.message.id], []), { log });
    return;
  }
  log(`ask ${r.setId}: all answered (with Other); sending as the owner's next turn`);
  const resolved = await answerAnchor(r.setId, i.message, r.questions[0]?.question ?? "");
  await handle(resolved.anchor, { authorId: i.user.id, text: answersText(r), menuIds: Object.values(r.messageIds ?? {}), ...relayedTurnMeta(resolved, r.card) });
}

/** Reply to an open menu → answer that question as "✏️ Other" (same effects as the modal). True when consumed. */
async function answerByReply(msg: Message, target: SendableChannels, replyRef: string, text: string, authorId: string): Promise<boolean> {
  const qid = asks.questionForReply(replyRef);
  if (!qid) return false;
  if (leavesOpen(text)) {
    log(`ask: reply to ${qid} asks back or defers; the menu stays open`);
    return false;
  }
  const q = asks.question(qid);
  const ticked = q?.multi ? [...asks.picks(qid)].map(String) : [];
  const r = asks.answer(qid, ticked, Date.now(), text);
  if (typeof r === "object" && r) closeRepeatsOf(r.setId); else closeRepeatsOfQid(qid);
  if (r === "unknown") return false;
  const [, setId = "", qi = "0"] = qid.split(":");
  const set = r === "partial" ? asks.openSets().find((s) => s.setId === setId) : r;
  const menuId = set?.messageIds?.[qi] ?? replyRef;
  const ch = msg.channel.isTextBased() ? msg.channel : target;
  const menu = "messages" in ch ? await ch.messages.fetch(menuId).catch(() => null) : null;
  if (menu) {
    const replyUpd = pickedUpdate(menu.content, `✅ ${formatCustomAnswer(text)}`);
    await menu.edit({ content: replyUpd.content, components: [] }).catch((e: Error) => log(`ask reply edit: ${e.message}`));
    await sendPickedExtras(menu, replyUpd);
  }
  void statusReact.set(msg, "✅");
  if (menuId !== replyRef) noteMenuAnswer([menuId], "reply"); // reply hit a non-last part of a long question
  if (r === "partial") {
    void markQueued(responseRefs([menuId], []), { log });
    log(`ask ${setId}: question ${qi} answered by a reply; waiting for the rest`);
    return true;
  }
  log(`ask ${r.setId}: all answered (last by a reply); sending as the owner's next turn`);
  const resolved = await answerAnchor(r.setId, menu ?? msg, r.questions[0]?.question ?? "");
  await handle(resolved.anchor, { authorId, text: answersText(r), menuIds: Object.values(r.messageIds ?? {}), ...relayedTurnMeta(resolved, r.card) });
  return true;
}

const menuJudge = jevMenuJudge({
  fetchFn: judgeFetch,
  keyFn: openRouterKey,
});
/**
 * Card voice-answer-closes-menu (owner 2026-10-31): text that is not a reply (a voice turn or typed message) and that
 * the judge maps to an option of an open menu in this channel, its parent, or a stack thread, answers that menu:
 * the pick is recorded, the menu is edited (buttons removed), Needs you clears, and the session gets one answers turn
 * (the owner's words included). Unsure: the menu stays open, a note says so, and the text runs as a normal turn.
 * True when consumed.
 */
async function answerByMatch(msg: Message, target: SendableChannels, text: string, authorId: string, byVoice: boolean, parentId: string | null, inCall = false): Promise<boolean> {
  const fmText = msg.channelId === FIRSTMATE_CHANNEL_ID || parentId === FIRSTMATE_CHANNEL_ID;
  const chans = [msg.channelId, parentId, ...(fmText ? Object.values(stackRouter.tracker.threads) : [])];
  const open = asks.openSets();
  const cands = menuCandidates(open, chans);
  if (!cands.length) return false;
  const m = await matchMenuAnswer(text, cands, menuJudge);
  const how = byVoice ? "voice" : "text";
  if (m.kind === "none") {
    log(`ask match (${how}): no answer (${m.detail})`);
    return false;
  }
  const link = (c: MenuCandidate) => (c.messageId ? `https://discord.com/channels/${msg.guildId ?? "@me"}/${open.find((s) => s.setId === c.setId)?.channelId ?? msg.channelId}/${c.messageId}` : `"${c.question.slice(0, 80)}"`);
  if (m.kind === "unsure") {
    log(`ask match (${how}): unsure (${m.detail})`);
    if (m.cands.length === 1) await target.send({ content: `❔ Not sure this ${byVoice ? "spoken" : "typed"} message answers the open question ${link(m.cands[0]!)}. The menu stays open; tap an option there.`, ...QUIET }).catch(() => {});
    return false;
  }
  const { cand, option } = m;
  const set = open.find((s) => s.setId === cand.setId);
  const r = asks.answer(AskStore.customId(cand.setId, cand.qi), [String(option)]);
  if (typeof r === "object" && r) closeRepeatsOf(r.setId); else closeRepeatsOfQid(AskStore.customId(cand.setId, cand.qi));
  if (r === "unknown") return false;
  log(`ask ${cand.setId}: question ${cand.qi} answered by ${how} -> option ${option + 1} (${m.confidence.toFixed(2)})`);
  // Card voice-answer-closes-menu: a call turn used as a menu answer starts no run, so no hold music; one short confirmation.
  if (inCall) void voicechat.confirmInstead(`Got it: ${cand.options[option]!.replace(/^\W+/u, "").slice(0, 80)}. Menu closed.`);
  const ch = set ? await client.channels.fetch(set.channelId).catch(() => null) : null;
  const menu = cand.messageId && ch && "messages" in ch ? await ch.messages.fetch(cand.messageId).catch(() => null) : null;
  const said = text.replace(/[*_`]/g, "").slice(0, 200);
  if (menu) {
    const matchUpd = pickedUpdate(menu.content, `✅ **${option + 1}** · ${byVoice ? "🎙️ answered by voice" : "⌨️ answered by text"}: *${said}*`);
    await menu.edit({ content: matchUpd.content, components: [] }).catch((e: Error) => log(`ask match edit: ${e.message}`));
    await sendPickedExtras(menu, matchUpd);
  }
  void statusReact.set(msg, "✅");
  if (cand.messageId) noteMenuAnswer([cand.messageId], byVoice ? "voice" : "text", text);
  if (r === "partial") {
    void markQueued(responseRefs(cand.messageId ? [cand.messageId] : [], []), { log });
    await target.send({ content: `✅ Recorded as the answer to ${link(cand)} → ${cand.options[option]}. The other questions of that menu are still open.`, ...QUIET }).catch(() => {});
    return true;
  }
  const note = `${answersText(r)}\n(Owner's ${byVoice ? "spoken" : "typed"} words: "${text.trim().slice(0, 500)}")`;
  const resolved = await answerAnchor(r.setId, menu ?? msg, r.questions[0]?.question ?? "");
  await handle(resolved.anchor, { authorId, text: note, menuIds: Object.values(r.messageIds ?? {}), ...relayedTurnMeta(resolved, r.card) });
  return true;
}

/** Discord CDN attachment of a long paste block (bridge's own message). */
async function attachmentText(url: string): Promise<string | null> {
  const u = new URL(url);
  if (u.protocol !== "https:" || !["cdn.discordapp.com", "media.discordapp.net"].includes(u.hostname)) return null;
  const r = await fetch(u, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) return null;
  const t = await r.text();
  return t.length <= 60_000 ? t : null;
}

/** "Send to FIRSTMATE": owner only; delivered only when FIRSTMATE is idle and its input box is empty. */
async function handleSendButton(i: ButtonInteraction): Promise<void> {
  const ok = buttonAllowed({
    userId: i.user.id,
    ownerId: OWNER_ID,
    guildId: i.guildId,
    ownGuildId: GUILD_ID,
    isDM: !i.inGuild(),
    messageAuthorId: i.message.author.id,
    botId: client.user?.id,
  });
  if (!ok) {
    log(`firstmate-send: refused button from ${i.user.id} (not owner or not a bridge message)`);
    await i.reply({ content: "Only the owner can use this button.", flags: MessageFlags.Ephemeral });
    return;
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const first = firstmate.check();
  if (!first.ok) {
    log(`firstmate-send: msg=${i.message.id} refused (${first.reason})`);
    await i.editReply(`${BUSY_TEXT}\n-# ${first.reason}`);
    return;
  }
  const file = i.message.attachments.find((a) => /^paste-\d+\.txt$/.test(a.name));
  const block = file ? await attachmentText(file.url).catch(() => null) : blockFromContent(i.message.content);
  if (block === null) {
    await i.editReply("Could not read the block from this message. Nothing was sent.");
    return;
  }
  const r = firstmate.deliver(block, i.message.id); // re-checks idle + empty input right before sending
  await i.editReply(r.ok ? `✅ Sent to FIRSTMATE (\`${r.id}\`).` : `${BUSY_TEXT}\n-# ${r.reason}`);
}

/** Run herdr on a pane's host (rig: local; Mac: over SSH). Arguments are shell-quoted. */
async function herdrOn(t: InjectTarget, args: string[], timeoutMs = 15_000): Promise<{ code: number; out: string; err?: string }> {
  const host = HOSTS.find((h) => h.machine === t.machine);
  if (!host) return { code: 1, out: "", err: `unknown host ${t.machine}` };
  const r = await sh(host.ssh, `${host.herdr} ${args.map(shellQuote).join(" ")}`, timeoutMs);
  return { code: r.code, out: r.out.toString("utf8"), err: r.err.toString("utf8") };
}

/** Orca #2 (owner 2026-10-19): guarded quick replies into a waiting mirrored pane (src/quickreply.ts). */
const injector = new PaneInjector({ herdr: herdrOn, readTail: (t) => mirror.readTail(t), log });

/** Wait card buttons: up to 5 per row. */
function waitRows(w: PaneWait): ActionRowBuilder<ButtonBuilder>[] {
  const buttons = choicesFor(w).map((c) =>
    new ButtonBuilder()
      .setCustomId(`${QR_PREFIX}${w.nonce}:${c.id}`)
      .setLabel(c.label)
      .setStyle(c.id === "r" ? ButtonStyle.Secondary : ButtonStyle.Primary),
  );
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let n = 0; n < buttons.length; n += 5) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(n, n + 5)));
  return rows;
}

/** Mirror hook: post a silent wait card, or close one (buttons removed, note added). */
const onWait: WaitHandler = async (e, w, action) => {
  const ch = await mirror.channel(e.channelId);
  if (!ch) return undefined;
  if ("open" in action) {
    const content = prepareOutbound(waitCard(e.tab, w)).messages[0]?.content.slice(0, 2000) ?? "";
    const sent = own(await ch.send({ content, components: waitRows(w), ...QUIET }));
    log(`quick-reply: ${w.kind} card for ${e.machine}:${e.paneId} (${sent.id})`);
    return sent.id;
  }
  if (!w.msgId || !("messages" in ch)) return undefined;
  const old = await ch.messages.fetch(w.msgId).catch(() => null);
  if (old) await old.edit({ content: closedCard(old.content, action.close), components: [], ...NO_PINGS });
  return undefined;
};

function quickReplyAllowed(i: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction): boolean {
  return buttonAllowed({
    userId: i.user.id,
    ownerId: OWNER_ID,
    guildId: i.guildId,
    ownGuildId: GUILD_ID,
    isDM: !i.inGuild(),
    messageAuthorId: i.message?.author.id ?? "",
    botId: client.user?.id,
  });
}

/** The open wait of the card's channel, when the press belongs to it. */
function openWait(i: ButtonInteraction | ModalSubmitInteraction, nonce: string): { e: MirrorEntry; w: PaneWait } | null {
  const e = mirror.byChannel(i.channelId ?? "");
  const w = e?.wait;
  if (!e || e.archived || !w || w.nonce !== nonce || w.msgId !== i.message?.id) return null;
  return { e, w };
}

async function handleQuickReply(i: ButtonInteraction): Promise<void> {
  if (!quickReplyAllowed(i)) {
    log(`quick-reply: refused button from ${i.user.id} (not owner or not a bridge message)`);
    await i.reply({ content: "Only the owner can answer.", flags: MessageFlags.Ephemeral });
    return;
  }
  const [nonce = "", cid = ""] = i.customId.slice(QR_PREFIX.length).split(":");
  const open = openWait(i, nonce);
  const choice = open ? choicesFor(open.w).find((c) => c.id === cid) : undefined;
  if (!open || !choice) {
    log(`quick-reply: refused ${i.customId} in ${i.channelId} (card is not the pane's open wait)`);
    await clearStaleButtonTap(i, {
      notice: "This question is no longer open.",
      content: (cur) => closedCard(cur, "⌛ This question is no longer open."),
    });
    return;
  }
  if (choice.id === "r") {
    const label = open.w.kind === "ask" ? "Your answer (one line)" : "Your reply";
    const input = new TextInputBuilder().setCustomId("text").setLabel(label).setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(MAX_TEXT);
    const title = shortLabel(open.w.ask?.question ?? `Reply to ${open.e.tab}`, 45);
    await i.showModal(new ModalBuilder().setCustomId(`${QR_MODAL_PREFIX}${nonce}`).setTitle(title).addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)));
    return;
  }
  await i.deferUpdate();
  await sendQuickReply(i, open.e, open.w, choice);
}

async function handleQuickReplyModal(i: ModalSubmitInteraction): Promise<void> {
  if (!quickReplyAllowed(i)) {
    log(`quick-reply: refused modal from ${i.user.id}`);
    await i.reply({ content: "Only the owner can answer.", flags: MessageFlags.Ephemeral });
    return;
  }
  const open = openWait(i, i.customId.slice(QR_MODAL_PREFIX.length));
  const choice = open ? choicesFor(open.w).find((c) => c.id === "r") : undefined;
  if (!open || !choice) {
    log(`quick-reply: refused ${i.customId} in ${i.channelId} (card is not the pane's open wait)`);
    await clearStaleModalTap(i, {
      notice: "This question is no longer open. Nothing was sent.",
      content: (cur) => closedCard(cur, "⌛ This question is no longer open."),
    });
    return;
  }
  await i.deferUpdate();
  await sendQuickReply(i, open.e, open.w, choice, i.fields.getTextInputValue("text"));
}

/** Inject, then show the result: the card says what was sent; a refusal is a private note. */
async function sendQuickReply(i: ButtonInteraction | ModalSubmitInteraction, e: MirrorEntry, w: PaneWait, choice: Choice, typed?: string): Promise<void> {
  w.sending = true;
  const r = await injector.inject(e, w, choice, typed).finally(() => (w.sending = false));
  if (!r.ok) {
    await i.followUp({ content: `⚠️ Not sent: ${r.reason}.`, flags: MessageFlags.Ephemeral, ...NO_PINGS });
    return;
  }
  if (e.wait?.nonce === w.nonce) {
    e.wait = undefined;
    mirror.save();
  }
  const shown = redactKnownSecrets(redact(r.sent).text).text.replace(/[`*_~|<>@]/g, "").slice(0, 300);
  const note = `✅ You sent “${shown}” <t:${Math.floor(Date.now() / 1000)}:t>${r.confirmed ? "" : " · the pane did not confirm it yet"}`;
  await i.message?.edit({ content: closedCard(i.message.content, note), components: [], ...NO_PINGS });
}

const BOAT_BIN = process.env.FM_BOAT_BIN ?? "boat";
const BOAT_LEDGER_FILE = process.env.FM_BOAT_LEDGER ?? join(process.env.FM_SPAWN_STATE ?? join(homedir(), ".local", "state", "fm-spawn"), "boat-sandboxes.jsonl");

function readBoatLedgerText(): string {
  try {
    return existsSync(BOAT_LEDGER_FILE) ? readFileSync(BOAT_LEDGER_FILE, "utf8") : "";
  } catch {
    return "";
  }
}

/** Read recent pane output; Boat wrapper panes have no Herdr agent so use `herdr pane read` (Finding #10). */
async function readPaneLines(e: InjectTarget & { boat?: boolean }, lines: number): Promise<{ code: number; out: string }> {
  return readPaneLinesImpl(e, lines, herdrOn);
}

/** Boat stop seam for src/panestop.ts: resolves worker PID + sandbox id from mirror, ps, runfeed, and ledger. */
const boatStopper: BoatStopper = createBoatStopper({
  mirror,
  fmDir: FM_DIR,
  boatBin: BOAT_BIN,
  readBoatLedgerText,
  execFileAsync,
});

const paneInspectDeps = () => ({
  mirror,
  fmDir: FM_DIR,
  itemsFile: ITEMS_FILE,
  noPings: NO_PINGS,
  quickReplyAllowed,
  herdrOn,
  boatStopper,
  log,
  readCards,
});

/** Orca #4: the pane's last 40 lines, private to the owner, redacted and code-fenced. */
async function handleScrollback(i: ButtonInteraction): Promise<void> {
  return handleScrollbackImpl(i, paneInspectDeps());
}

/** 🔍 Inspect ephemeral detail view for a job channel or Stack Sub-Queue item (owner-only). */
async function handleJobInspect(i: ButtonInteraction | StringSelectMenuInteraction, customId: string): Promise<void> {
  return handleJobInspectImpl(i, customId, paneInspectDeps());
}

/** ❌ Stop on a terminal or Boat job (owner 2026-10-28 + Boat parity): stop Boat sandbox/worker or send Esc to OMP pane. */
async function handlePaneStop(i: ButtonInteraction | StringSelectMenuInteraction, customId = i.customId): Promise<void> {
  return handlePaneStopImpl(i, paneInspectDeps(), customId);
}
async function setReaction(msg: Message, emoji: string, on: boolean): Promise<void> {
  try {
    if (on) await msg.react(emoji);
    // Custom emojis are cached by id; unicode ones may be cached with or without U+FE0F.
    // Remove our own reaction over REST (the message cache can be stale). Custom emoji -> "name:id".
    else {
      const custom = emoji.match(/^<a?:(\w+):(\d+)>$/);
      const key = custom ? `${custom[1]}:${custom[2]}` : encodeURIComponent(emoji);
      await client.rest.delete(`/channels/${msg.channelId}/messages/${msg.id}/reactions/${key}/@me`);
    }
  } catch (e) {
    // A removal from a deleted message (fm-clean moved it) has nothing left to remove: not worth a log line.
    if (!on && e instanceof DiscordAPIError && e.code === 10008) return;
    log(`reaction ${emoji} failed: ${(e as Error).message}`);
  }
}

function fmtAge(since: number): string {
  return shortAge(Date.now() - since);
}



/** `!status` reply (card discord-queue-collapse): running jobs fold to one summary line; buttons show/page/hide them. */
function statusReply(expanded = false, page = 0): { content: string; components: ActionRowBuilder<ButtonBuilder>[] } {
  const st = queue.status();
  const running = st.running.map((j) => {
    const place = j.key.startsWith("dm-") ? "DM" : channelMention(j.key, "a closed channel");
    return { id: j.id, label: j.label, since: j.since, place, group: masterJobView(j.id, j.label, j.preview).stack ?? place };
  });
  const r = renderStatusReply({
    running,
    queued: st.queued.map((j) => ({ id: j.id, label: j.label, since: j.since })),
    max: st.max,
    draining: queue.draining(),
    dash: DASHBOARD_BASE_URL,
    expanded,
    page,
    formatAge: fmtAge,
    stackEmoji: (name) => stackRouter.stack(name)?.emoji,
  });
  return { content: r.content, components: toActionRows(r.buttons) };
}

/**
 * Discord → mirrored pane. Nothing is typed into the pane. If no omp process holds the pane's
 * session, the turn continues that session file in the sandbox (`omp -p --resume`). Otherwise it
 * runs in the linked side session, with a read-only excerpt of the pane's transcript as context.
 */
/**
 * Card discord-prompt-effort-keyword: CLI args with the prompt-asked effort. omp keeps a new session's --thinking for
 * later --continue turns, so the next turn without an asked level passes "auto" back (one turn only).
 */
function effortArgsFor(key: string, base: string[], asked: string | null, isolated: boolean, pinned: string | null = null, askedReason?: string): string[] {
  const r = resolveEffortArgs({ base, asked, askedReason, pinned, isolated, hadTurnOverride: askedEffortSessions.has(key) });
  if (r.reason) log(`effort: key=${key} --thinking ${r.args[r.args.lastIndexOf("--thinking") + 1] ?? "default"} (${r.reason})`);
  if (r.nextTurnOverride) askedEffortSessions.add(key);
  else askedEffortSessions.delete(key);
  return r.args;
}

async function runMirrored(
  channelId: string,
  threadId: string | null,
  target: SendableChannels,
  p: Omit<PromptInput, "followUp" | "context">,
  paneOnly = false,
  runId?: string,
  model?: string,
  effort: string | null = null,
  skipAutoRotate = false,
  pinnedThinking: string | null = null,
  extraArgs: string[] = [],
  modelSourceOverride?: string,
  askedReason?: string,
): Promise<RunResult> {
  const d = await mirror.decide(channelId, threadId, FIRSTMATE_CHANNEL_ID);
  if (!d) throw new Error("this channel is no longer mirrored");
  if (d.mode === "busy") throw new NotContinued(d.reason);
  // P5 automatic continue: only the pane's own session, never a side session; never while a live omp holds it.
  if (paneOnly && d.mode !== "pane") throw new NotContinued(d.reason);
  const cancelledEarly = (startedAt: number): RunResult => ({
    ok: false, timedOut: false, idle: false, cancelled: true, code: null, stdout: "", stderrTail: "", durationMs: Date.now() - startedAt, startedAt,
  });
  // Owner 2026-10-19: Qwen never writes into the pane's own (Claude) session; it gets its own side session.
  if (isolatedTag(model)) {
    const key = qwenSessionKey(sideSessionKey(d.entry, threadId), model);
    log(`mirror: ${isolatedTag(model)} side session ${key} for ${d.entry.machine}:${d.entry.paneId}`);
    const waitStarted = Date.now();
    if (!(await waitSessionFreeOrCancel(key, target.id))) return cancelledEarly(waitStarted);
    const rotation = planSessionRotation({ key, sessionDir: sessionDir(key), maxTokens: autoRotateThreshold(), explicitFresh: false, skipAutoRotate });
    if (rotation.rotate) log(`session-rotate: ${key} reached ${rotation.prevUsed} tokens (limit ${rotation.maxTokens}); starting fresh`);
    const content = rotation.rotate ? `${rotation.notice}${p.content}` : p.content;
    const prompt = buildPrompt({ ...p, content, where: `${p.where} (Qwen side session)`, followUp: !rotation.rotate && hasSession(key), approvals: approvals.takeResults(key) });
    const res = await runOmpTracked(key, d.cwd, prompt, { channelId: target.id, runId, model, fresh: rotation.rotate }, { modelSource: "isolated-mirror", requestedThinking: effort });
    if (rotation.rotate && !res.cancelled && res.sessionFile && res.sessionFile !== rotation.prevFile) {
      recordSessionRotation(STATE_DIR, { key, prevUsed: rotation.prevUsed, maxTokens: rotation.maxTokens, prevModel: rotation.prevModel });
    }
    return res;
  }
  if (d.mode === "pane") {
    log(`mirror: continuing pane session ${d.entry.machine}:${d.entry.paneId} (no live omp)`);
    mirror.busy.add(d.entry.channelId);
    trackMirrorPane(d.entry.paneId, d.entry.channelId, "busy");
    try {
      let paneModel = model;
      let paneEffort = effort;
      let paneBaseExtra = extraArgs;
      let paneModelSource = modelSourceOverride ?? (model ? "override" : "mirror-pane");
      let paneAskedReason = askedReason;
      if (modelSourceOverride === "answer-shadow-advisor") {
        const paneStored = storedModel(d.sessionFile);
        if (paneStored && !isPooledProvider(paneStored)) {
          log(`answer-shadow: refused advisor override on isolated stored pane session (${paneStored})`);
          paneModel = undefined;
          paneEffort = null;
          paneBaseExtra = extraArgs.filter((a) => a !== "--advisor");
          paneModelSource = "mirror-pane";
          paneAskedReason = undefined;
        }
      }
      const paneExtra = effortArgsFor(d.key, paneBaseExtra, paneEffort, false, pinnedThinking, paneAskedReason);
      return await runOmpTracked(
        d.key,
        d.cwd,
        buildPrompt({ ...p, where: `${p.where} (continuing the pane's own session)`, followUp: true, approvals: approvals.takeResults(d.key) }),
        { channelId: target.id, resumeFile: d.sessionFile, runId, model: paneModel, extraArgs: paneExtra },
        { modelSource: paneModelSource, requestedThinking: extractThinkingFlag(paneExtra) ?? null },
      );
    } finally {
      await mirror.markConsumed(d.entry);
      mirror.busy.delete(d.entry.channelId);
      trackMirrorPane(d.entry.paneId, d.entry.channelId, "idle");
    }
  }
  log(`mirror: side session ${d.key} for ${d.entry.machine}:${d.entry.paneId} (${d.reason})`);
  const waitStarted = Date.now();
  if (!(await waitSessionFreeOrCancel(d.key, target.id))) return cancelledEarly(waitStarted);
  const rotation = planSessionRotation({ key: d.key, sessionDir: sessionDir(d.key), maxTokens: autoRotateThreshold(), explicitFresh: false, skipAutoRotate });
  if (rotation.rotate) log(`session-rotate: ${d.key} reached ${rotation.prevUsed} tokens (limit ${rotation.maxTokens}); starting fresh`);
  const context = d.context ? { title: `pane "${d.entry.tab}" session (${d.entry.machine})`, text: d.context } : undefined;
  const content = rotation.rotate ? `${rotation.notice}${p.content}` : p.content;
  const prompt = buildPrompt({ ...p, content, where: `${p.where} (side session)`, followUp: !rotation.rotate && hasSession(d.key), context, approvals: approvals.takeResults(d.key) });
  const sideExtra = effortArgsFor(d.key, extraArgs, effort, false, pinnedThinking, askedReason);
  const res = await runOmpTracked(d.key, d.cwd, prompt, { channelId: target.id, runId, model, extraArgs: sideExtra, fresh: rotation.rotate }, { modelSource: modelSourceOverride ?? (model ? "override" : "mirror-side"), requestedThinking: extractThinkingFlag(sideExtra) ?? null });
  if (rotation.rotate && !res.cancelled && res.sessionFile && res.sessionFile !== rotation.prevFile) {
    recordSessionRotation(STATE_DIR, { key: d.key, prevUsed: rotation.prevUsed, maxTokens: rotation.maxTokens, prevModel: rotation.prevModel });
  }
  return res;
}

/**
 * `asOwner`: the owner's answer picked from an ask menu (the interaction user was already checked
 * against OWNER_ID); `msg` is then the bridge's own question message, used only for routing.
 */
/**
 * One live "queue board" per channel (owner request 2026-10-13): the first Queued notice is kept,
 * and later queue/start/finish events are appended to it instead of posting a new stack.
 */
/** One standalone, silent queue message per channel. */
const queueBoards = new Map<string, { msg: Message; text: string; recent: string[] }>();

/** 🔙 Undo (was ↩️; owner 2026-10-22: the ↩️ button emoji did not show on the phone, U+21A9 needs FE0F) after Stop (owner request 2026-10-14): a new run in the same session that reverts the stopped turn. */
const UNDO_PREFIX = "undo:";
/** Owner 2026-11-01: after every run, one notice when the run used the paid OpenRouter Claude fallback (src/apifallback.ts). */
function noteApiFallback(res: RunResult | undefined, label: string): void {
  if (!res) return;
  void checkApiFallback({
    sessionFile: res.sessionFile,
    startedAt: res.startedAt,
    channelLabel: label,
    log,
    post: async (text) => {
      const ch = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
      if (ch?.isSendable()) await ch.send({ content: text, allowedMentions: { parse: [] } });
    },
  });
}

const undoJobs = new Map<string, { msg: Message; startedAt: number; text: string; stopMsg?: Message }>();

async function handleUndoButton(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID || i.message.author.id !== client.user?.id) {
    await i.reply({ content: "Only the owner can undo.", flags: MessageFlags.Ephemeral });
    return;
  }
  const u = undoJobs.get(i.customId.slice(UNDO_PREFIX.length));
  if (!u) {
    await i.update({ components: [] }).catch(() => {});
    await i.followUp({ content: "Nothing to undo for this one any more (the bot restarted).", flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  undoJobs.delete(i.customId.slice(UNDO_PREFIX.length));
  await i.update({ content: "🛑 Stopped. 🔙 Undo requested.", components: [] });
  const since = new Date(u.startedAt).toISOString();
  const quoted = u.text.replace(/\s+/g, " ").slice(0, 300);
  await handle(u.msg, {
    authorId: i.user.id,
    text: [
      `[Undo button] The owner stopped your previous turn (started ${since}, request: "${quoted}") and wants everything it changed reverted.`,
      "Restore files, git state (uncommitted edits and any commits made in that turn; never force-push), configs and services to how they were before that turn started.",
      "Do not redo the original request. Leave changes from earlier turns alone. If something cannot be undone (sent messages, orders, external effects), say exactly what. Then report briefly what you reverted.",
    ].join(" "),
  });
}

/** ▶️ Resume after Stop (owner 2026-10-30): continue the same session; the original prompt is not resent. */
async function handleResumeButton(i: ButtonInteraction): Promise<void> {
  const d = resumeDecision(undoJobs, i.customId, i.user.id, OWNER_ID, i.message.author.id === client.user?.id);
  if (d.kind === "denied") return void (await i.reply({ content: "Only the owner can resume.", flags: MessageFlags.Ephemeral }));
  if (d.kind === "gone") {
    // Keep 🗑️ Remove: it is stateless and still works (review 2026-10-31).
    const rm = new ButtonBuilder().setCustomId(`${DUMP_PREFIX}${i.customId.slice(RESUME_PREFIX.length)}`).setLabel("Remove").setEmoji("🗑️").setStyle(ButtonStyle.Danger);
    await i.update({ components: [new ActionRowBuilder<ButtonBuilder>().addComponents(rm)] }).catch(() => {});
    return void (await i.followUp({ content: "Cannot resume this one any more (already resumed or undone, or the bot restarted). Type \"continue\" in the channel.", flags: MessageFlags.Ephemeral }).catch(() => {}));
  }
  undoJobs.delete(i.customId.slice(RESUME_PREFIX.length));
  await i.update({ content: "🛑 Stopped. ▶️ Resumed.", components: [] });
  await handle(d.job.msg, { authorId: i.user.id, text: d.text });
}

/** 🗑️ Remove after Stop (owner request 2026-10-21): red "Remove" → green "Confirm?" → deletes the 🛑 Stopped reply and
 * the stopped request message. Stateless (the request is the reply's reference), so it also works after a bot restart. */
const DUMP_PREFIX = "dump:";
const DUMP_OK_PREFIX = "dumpok:";
const DUMP_NO_PREFIX = "dumpno:";
function stoppedRow(id: string | number): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${RESUME_PREFIX}${id}`).setLabel("Resume").setEmoji("▶️").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${UNDO_PREFIX}${id}`).setLabel("Undo its changes").setEmoji("🔙").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`${DUMP_PREFIX}${id}`).setLabel("Remove").setEmoji("🗑️").setStyle(ButtonStyle.Danger),
  );
}

async function handleDumpButton(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID || i.message.author.id !== client.user?.id) {
    await i.reply({ content: "Only the owner can remove this.", flags: MessageFlags.Ephemeral });
    return;
  }
  const id = i.customId.slice(i.customId.indexOf(":") + 1);
  if (i.customId.startsWith(DUMP_NO_PREFIX)) {
    await i.update({ components: [stoppedRow(id)] });
    return;
  }
  if (i.customId.startsWith(DUMP_PREFIX)) {
    const confirm = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${DUMP_OK_PREFIX}${id}`).setLabel("Confirm remove?").setEmoji("✅").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`${DUMP_NO_PREFIX}${id}`).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
    );
    await i.update({ components: [confirm] });
    return;
  }
  // Confirmed: delete the stopped request (the message this reply points to) and the 🛑 Stopped reply.
  await i.deferUpdate().catch(() => {});
  undoJobs.delete(id);
  const refId = i.message.reference?.messageId;
  const failures: string[] = [];
  // Owner-verified press above: allow exactly these two ids through fm-guard (card fm-remove-button-guard).
  await ownerDelete([refId, i.message.id].filter((x): x is string => Boolean(x)), async () => {
    if (refId && i.channel) await i.channel.messages.delete(refId).catch((e: Error) => { log(`dump: request delete failed: ${e.message}`); failures.push(`request: ${e.message}`); });
    await i.message.delete().catch((e: Error) => { log(`dump: stopped-reply delete failed: ${e.message}`); failures.push(`reply: ${e.message}`); });
  });
  if (failures.length) {
    await i.editReply({ components: [stoppedRow(id)] }).catch(() => {});
    await i.followUp({ content: `⚠️ Remove failed: ${failures.join("; ").slice(0, 1800)}`, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

/** 🗑️ Destroy card (owner 2026-12-05, card fm-card-destroy): two-step confirm button on Discord card surfaces. */
async function runFmDestroy(card: string, reason: string): Promise<CardDestroyResult> {
  return runFmDestroyImpl(card, reason, {
    fmBin: join(import.meta.dir, "..", "kit", "bin", "fm"),
    onDestroyed: () => masterQueue?.schedule(0, true),
  });
}

async function handleCardDestroyButton(i: ButtonInteraction): Promise<void> {
  return handleCardDestroyButtonImpl(i, {
    ownerId: OWNER_ID,
    botUserId: client.user?.id,
    destroyCard: runFmDestroy,
  });
}
/** ❌ Stop / cancel (owner request 2026-10-13). */
const STOP_PREFIX = "stop:";
const workingMsgs = new Map<number, Message>();
const finishedJobs = new Map<number, ChromeOutcome>();
/** Owner 2026-10-15: every 10 s the Working message shows a real liveness check (src/heartbeat.ts). */
const heartbeatTimers = new Map<number, NodeJS.Timeout>();
const jobKeys = new Map<number, string>();
/** Owner 2026-10-15: board rows link to the job's message (jump link), so no manual scrolling. */
const jobLinks = new Map<number, string>();
/** 📋 Master queue: each owner job's own message (its row links there, also after the job ended). */
const jobOwnerLinks = new Map<number, string>();
const boardItem = (id: number, text: string) => {
  const url = jobLinks.get(id);
  const t = maskedLabelText(text);
  const stack = jobStacks.get(id);
  // Owner 2026-10-24: same format as the 📋 Master queue: one short title line, the place on an indented second line.
  const short = t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1).trimEnd()}…` : t;
  const thread = stack ? stackRouter.tracker.threads[stack] : undefined;
  const where = stack ? channelMention(thread, `${stack} stack`) : "";
  return `${url ? `[${short}](<${url}>)` : short}${where ? `\n\u2003\u2003↳ ${where}` : ""}`;
};
/** Owner 2026-10-15: queue position as a number emoji on each waiting message (1️⃣ 2️⃣ 3️⃣ …). */
/** Owner 2026-10-15: animated spinning ⚙️ (Twemoji artwork, app emoji from scripts/make-spin-gear.ts) while a job runs. */
const WORKING = WORKING_EMOJI.trim() || "⚙️";
const queuedNotes = new Map<number, Message>();
const queuedMsgs = new Map<number, { msg: Message }>();
/**
 * Owner 2026-10-23 (Discord UX item 9): one status reaction per message (⏳ → ⚙️ → ✅/❌), settled for 1.5 s so
 * a job that starts at once never shows ⏳. Queue-number badges are gone: the queue board shows positions.
 */
const statusReact = new StatusReactions<Message>(setReaction, 1_500, new Set(["✅", "❌"]));
/** A queued job that left the queue without starting (cancelled) loses its ⏳. */
function syncBadges(): void {
  const st = queue.status();
  const live = new Set([...st.queued, ...st.running].map((q) => q.id));
  for (const [id, q] of queuedMsgs) {
    if (live.has(id)) continue;
    queuedMsgs.delete(id);
    void statusReact.set(q.msg, null); // started jobs leave queuedMsgs in onStart, so this is a cancel
  }
}
/** Cancel a queued job: forget its per-job state and redraw its channel's ⏳ Queue board (src/cancel.ts). */
function cancelQueued(id: number): boolean {
  return cancelQueuedJob(id, {
    cancel: (x) => queue.cancel(x),
    jobKeys,
    maps: [jobLinks, jobOwnerLinks, queuedNotes],
    cleanup: (x) => {
      syncBadges();
      closeTransientThread(x);
    },
    redraw: (ch) => void editBoard(ch, ""),
  });
}
const cancelRow = (id: number) =>
  new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${STOP_PREFIX}${id}`).setLabel("Cancel").setEmoji("❌").setStyle(ButtonStyle.Danger),
  );

async function handleRetryButton(i: ButtonInteraction): Promise<void> {
  return handleRetryButtonImpl(i, {
    ownerId: OWNER_ID,
    sessionPrefix: SESSION_PREFIX,
    retryJobs,
    onRetry: (job) => handle(job.msg, { authorId: OWNER_ID, text: job.text, attachments: job.attachments, restored: true }),
  });
}

async function handleStopButton(i: ButtonInteraction): Promise<void> {
  return handleStopButtonImpl(i, {
    ownerId: OWNER_ID,
    botUserId: client.user?.id,
    stopPrefix: STOP_PREFIX,
    cancelQueued,
    jobKeys,
    stopRun,
  });
}
/**
 * Queue board (owner 2026-10-15): its own SILENT message (no notification), always the last message in the
 * channel while a queue exists. Reprinted below every new message (debounced), updated by edits.
 * Number buttons at the bottom cancel the matching waiting job, so no per-message "Queued." notes.
 */
const SILENT = { flags: MessageFlags.SuppressNotifications as const };
function waitingFor(channelId: string) {
  return queue.status().queued.filter((q) => jobKeys.get(q.id) === channelId);
}
interface RenderedBoardPayload {
  text: string;
  rows: ActionRowBuilder<MessageActionRowComponentBuilder>[];
  controlSig: string;
  agelessSig: string;
}

/** Render board text and matching component rows from one stack snapshot (avoids double disk reads and text/button skew). */
function renderBoardWithComponents(channelId: string, recent: string[]): RenderedBoardPayload {
  const st = queue.status();
  const mine = (id: number) => jobKeys.get(id) === channelId;
  const running = st.running.filter((r) => mine(r.id)).map((r) => `${WORKING} ${boardItem(r.id, r.preview ?? r.label)}`);
  const all = waitingFor(channelId).map((q, n) => `${n + 1}. ${boardItem(q.id, q.preview ?? q.label)}`);
  // Cut waiting rows (not the Restart pending / Finished lines) when the board would be too long.
  const budget = 1300;
  const waiting: string[] = [];
  let used = 0;
  for (const [n, l] of all.entries()) {
    if (used + l.length + 1 > budget) {
      waiting.push(`… ${all.length - n} more`);
      break;
    }
    waiting.push(l);
    used += l.length + 1;
  }
  const stackLines =
    channelId === FIRSTMATE_CHANNEL_ID
      ? stackRouter.tracker.boardLines((j) => (j.link ? `[${maskedLabelText(j.preview)}](${j.link})` : maskedLabelText(j.preview)))
      : [];
  const stackName = Object.entries(stackRouter.tracker.threads).find(([, id]) => id === channelId)?.[0];
  const stackSub = stackName ? buildStackSubQueue(stackName) : null;
  // Pass raw job lines (not pre-truncated stackSub.lines) so fitBoardSections owns the single `… N more` marker.
  const stackRunning = stackSub?.jobs.map((j) => j.line) ?? [];
  const stackJobCount = stackSub?.jobs.length ?? 0;
  const header = selectQueueBoardHeader({
    runningCount: running.length,
    waitingCount: waiting.length,
    stackRouterCount: stackLines.length,
    stackRunningCount: stackJobCount,
    gear: WORKING,
  });
  const chatLines = [...running, ...waiting, ...(stackLines.length ? ["\u200b", ...stackLines] : [])];
  const stackHeader =
    stackRunning.length && !isRunningBoardHeader(header)
      ? ["\u200b", runningBoardHeader(stackJobCount, WORKING), BOARD_SUB]
      : [];
  const emptyNotice =
    !running.length && !waiting.length && !stackRunning.length
      ? ["*No messages waiting. (Herdr sessions may still be working.)*"]
      : [];
  // Other channels' jobs also hold the restart; name them (labels start with "#channel").
  const elsewhere = [...st.running, ...st.queued].filter((r) => !mine(r.id)).map((r) => r.label.match(/^#[\w-]+/)?.[0] ?? "another channel");
  const pending = pendingLine(pendingRestart(), elsewhere, queue.draining(), holdingJobs(channelId));
  const maint = maintLine(readMaintPause());
  const notices = [...(pending ? ["\u200b", pending] : []), ...(maint ? ["\u200b", maint] : [])];
  const recentBlock = recent.length ? ["\u200b", "🏁 **Finished**", BOARD_SUB, ...recent.slice(-5)] : [];
  const footer = stackName
    ? [BOARD_RULE, ...(DASHBOARD_BASE_URL ? [`🗂️ [Dashboard](<${DASHBOARD_BASE_URL}>)`, BOARD_RULE] : [])]
    : [];

  const text = fitBoardSections({
    head: [BOARD_RULE, header, BOARD_SUB],
    chatLines,
    stackHeader,
    stackRunning,
    stackTotalJobs: stackJobCount,
    emptyNotice,
    scopedStats: stackSub?.statsLines,
    scopedNeedsYou: stackSub?.needsYouLines,
    notices,
    recent: recentBlock,
    footer,
  });

  const base: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [checkRow(channelId)];
  const rows =
    !stackName || channelId === FIRSTMATE_CHANNEL_ID || !stackSub
      ? base
      : [...base, ...buildSubQueueRows(stackSub.controls)].slice(0, 5);
  const controlSig = !stackName || channelId === FIRSTMATE_CHANNEL_ID || !stackSub ? "" : JSON.stringify(stackSub.controls);
  return {
    text,
    rows,
    controlSig,
    agelessSig: `${stripBoardAges(text)}\n---\n${controlSig}`,
  };
}

function renderBoard(channelId: string, recent: string[]): string {
  return renderBoardWithComponents(channelId, recent).text;
}

/** Build live per-card telemetry map (mirror + runfeed) for a stack's Stack Sub-Queue. */
function buildStackLiveMap(cards: FmCard[] | null): Record<string, StackJobLive> {
  return buildStackLiveMapImpl(cards, { fmDir: FM_DIR, entries: mirror.entries, herdrSnapshot });
}
function buildStackSubQueue(stackName: string) {
  const cards = readCards(ITEMS_FILE) ?? [];
  return renderStackSubQueue({
    stack: stackName,
    cards,
    res: {
      guild: GUILD_ID,
      job: (job) => masterJobPlace(job),
      areaStack: (area) => {
        const a = area.toLowerCase().trim();
        const pre = a.split(":")[0]!.trim();
        return stackRouter.cfg.stacks.find((s) => [a, pre].some((x) => x && (x === s.name || s.areas.some((y) => y.toLowerCase() === x))))?.name;
      },
    },
    dash: DASHBOARD_BASE_URL,
    gear: WORKING,
    live: buildStackLiveMap(cards),
  });
}

/** Build the full component array for a queue board (Check row + Stack Sub-Queue controls, always <= 5 rows). */
function boardComponents(channelId: string): { rows: ActionRowBuilder<MessageActionRowComponentBuilder>[]; controlSig: string } {
  const { rows, controlSig } = renderBoardWithComponents(channelId, []);
  return { rows, controlSig };
}

/** UX item 6: while draining, the running jobs that hold the restart (linked to their Working… message). */
function holdingJobs(channelId: string): string[] {
  if (!queue.draining()) return [];
  // Only this channel's own jobs show their preview and link; other channels show just their #name.
  return queue.status().running.map((r) => `${jobKeys.get(r.id) === channelId ? boardItem(r.id, r.preview ?? r.label) : channelMention(r.channelId ?? jobKeys.get(r.id), r.label.match(/^#[\w-]+/)?.[0] ?? "another channel")} (running ${fmtAge(r.since)})`);
}

/** 🩺 Check (UX item 5): button on Working… and on the queue board; also posted by itself (quiet run, no start). */
const checkButton = (channelId: string) => new ButtonBuilder().setCustomId(`${CHECK_PREFIX}${channelId}`).setLabel("Check").setEmoji("🩺").setStyle(ButtonStyle.Secondary);
const checkRow = (channelId: string) => new ActionRowBuilder<ButtonBuilder>().addComponents(checkButton(channelId));
/** Check reports per job, deleted when the job ends well (they only matter while it runs). */
const checkMsgs = new Map<number, Message[]>();
const autoChecked = new Set<number>();
/** Last "no Working… within 60 s" report per channel (at most one per 5 min). */
const noStartChecked = new Map<string, number>();

function buildCheck(channelId: string, reason: "button" | "quiet" | "no-start"): string {
  const now = Date.now();
  const st = queue.status();
  const run = st.running.find((r) => jobKeys.get(r.id) === channelId);
  const hb = run ? runHeartbeat(channelId) : undefined;
  const view = hb ? (hb.lastView && now - hb.lastView.now < 20_000 ? hb.lastView : hb.pid ? hb.sample(now) : null) : null;
  const holding = holdingJobs(channelId);
  const waiting = waitingFor(channelId);
  const p = pendingRestart();
  return formatCheck({
    now,
    reason,
    job: run ? { id: run.id, startedAt: run.since, preview: run.preview ?? run.label } : null,
    pid: hb?.pid ?? 0,
    view,
    children: hb ? childProcs(view, hb.pid) : [],
    recent: hb?.recent ?? [],
    sessionFile: hb?.sessionFile,
    idleLimitMs: IDLE_TIMEOUT_MS,
    restart: { pending: Boolean(p), updates: p?.updates ?? 0, draining: queue.draining(), holding },
    queue: {
      waitingHere: waiting.map((q) => q.preview ?? q.label),
      runningAll: st.running.length,
      queuedAll: st.queued.length,
      max: st.max,
      waitReason: waiting.length
        ? (waitReason({ draining: queue.draining(), paused: waiting[0]?.bypassPause ? null : (readMaintPause()?.reason ?? null), sameChannelRunning: Boolean(run), running: st.running.length, max: st.max, holding, runningLabels: st.running.map((r) => channelMention(r.channelId ?? jobKeys.get(r.id), r.label.match(/^#[\w-]+/)?.[0] ?? "another channel")) }) ?? undefined)
        : undefined,
    },
  });
}

/** Post a check report in the channel (silent); remembered under the running job so a good finish removes it. */
async function postCheck(channelId: string, reason: "quiet" | "no-start", replyTo?: Message, jobId?: number): Promise<void> {
  const ch = await client.channels.fetch(channelId).catch(() => null);
  if (!ch?.isSendable()) return;
  const content = buildCheck(channelId, reason);
  const opts = { content, components: [checkRow(channelId)], ...QUIET };
  const m = replyTo ? await replyTo.reply(opts).catch(() => null) : await ch.send(opts).catch(() => null);
  log(`check ${reason} ${channelId} posted=${Boolean(m)}`);
  fileCheck(channelId, m, jobId);
}

/** File a report under the job that ran when it was asked for; that job already ended: nothing to keep it for. */
function fileCheck(channelId: string, m: Message | null, jobId = queue.status().running.find((r) => jobKeys.get(r.id) === channelId)?.id): void {
  if (!m || jobId === undefined) return;
  if (queue.status().running.some((r) => r.id === jobId)) checkMsgs.set(jobId, [...(checkMsgs.get(jobId) ?? []), own(m)]);
}

async function handleCheckButton(i: ButtonInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) return void (await i.reply({ content: "Only the owner can run a check.", flags: MessageFlags.Ephemeral }));
  const channelId = i.customId.slice(CHECK_PREFIX.length);
  const jobId = queue.status().running.find((r) => jobKeys.get(r.id) === channelId)?.id;
  await i.reply({ content: buildCheck(channelId, "button"), components: [checkRow(channelId)], ...QUIET });
  fileCheck(channelId, await i.fetchReply().catch(() => null), jobId);
  log(`check button ${channelId} job=${jobId ?? "none"}`);
}

/** ↪️ Handoff (UX item 8): `/handoff to:<channel> [note]` and the message action "Send to another channel". */
const HANDOFF_COMMANDS: (ApplicationCommandDataResolvable & { name: string })[] = [
  {
    name: "handoff",
    description: "Move this conversation to another channel (link, session log and a summary there)",
    options: [
      { type: ApplicationCommandOptionType.Channel, name: "to", description: "Destination channel or thread", required: true, channel_types: [ChannelType.GuildText, ChannelType.PublicThread, ChannelType.GuildVoice] },
      { type: ApplicationCommandOptionType.String, name: "note", description: "What the agent there should do next (optional)", required: false, max_length: 400 },
    ],
  },
  { type: ApplicationCommandType.Message, name: HANDOFF_MENU_NAME },
];

/** The bridge answers the owner in this channel (mapped, mirrored or pinned-model channel, or a thread under one). */
function bridgeChannel(ch: Channel | null): ch is SendableChannels & { guildId: string } {
  if (!ch || ch.isDMBased() || !ch.isSendable() || !("guildId" in ch) || ch.guildId !== GUILD_ID) return false;
  const parentId = ch.isThread() ? ch.parentId : null;
  if (mirror.resolve(ch.id, parentId).entry) return true;
  const info = { authorId: OWNER_ID, authorIsBot: false, guildId: ch.guildId, channelId: ch.id, isDM: false, isThread: ch.isThread(), parentId };
  return Boolean(unrestrictedRoute(info, CONFIG.unrestrictedChannelIds)) || route(info).kind !== "ignore";
}

async function doHandoff(srcId: string, destId: string, note: string | null, upToMessageId?: string): Promise<string> {
  if (srcId === destId) return "↪️ That is this channel. Pick another one.";
  const [src, dest] = await Promise.all([client.channels.fetch(srcId).catch(() => null), client.channels.fetch(destId).catch(() => null)]);
  if (!src?.isTextBased() || src.isDMBased()) return "❌ The source channel is not readable.";
  if (!bridgeChannel(dest)) return `❌ ${channelMention(destId, "That channel")} is not a channel the bot answers in (mapped, mirrored or a thread under one). Pick another one.`;
  const parentId = src.isThread() ? src.parentId : null;
  const { entry, threadId: srcThread } = mirror.resolve(srcId, parentId);
  const logs = sourceLogs({
    sessionsDir: SESSIONS_DIR,
    channelId: srcId,
    sideKey: entry ? sideSessionKey(entry, srcThread) : null,
    paneSession: entry?.machine === "rig" ? entry.sessionFile : null,
  });
  const fetched = await src.messages.fetch({ limit: 20, ...(upToMessageId ? { before: upToMessageId } : {}) }).catch(() => null);
  const list = [...(fetched?.values() ?? [])].reverse();
  if (upToMessageId) {
    const m = await src.messages.fetch(upToMessageId).catch(() => null);
    if (m) list.push(m);
  }
  const recent = excerpt(list.map((m) => ({ author: m.author.id === OWNER_ID ? "owner" : m.author.username, fromBot: m.author.id === client.user?.id, content: m.content })));
  const srcName = "name" in src && src.name ? `#${src.name}` : `channel ${srcId}`;
  const srcUrl = upToMessageId ? `https://discord.com/channels/${GUILD_ID}/${srcId}/${upToMessageId}` : `https://discord.com/channels/${GUILD_ID}/${srcId}`;
  const h = { srcName, srcMention: channelMention(srcId, srcName), srcUrl, logs, note, recent, transcript: logExcerpt(logs) };
  const card = own(await dest.send({ content: handoffCard(h), ...QUIET }).catch((e) => void log(`handoff card: ${(e as Error).message}`)));
  if (!card) return "❌ The bot could not post in that channel.";
  if (src.isSendable()) await src.send({ content: backLink(channelMention(destId, "the new channel"), card.url), ...QUIET }).catch(() => {});
  log(`handoff ${srcId} -> ${destId} logs=${logs.length} recent=${recent.length}`);
  void handle(card, { authorId: OWNER_ID, text: handoffPrompt(h), menuIds: [] }) // menuIds: [] = no card refs scanned in bot-written text.catch((e) => log(`handoff run ${destId}: ${(e as Error).message}`));
  return `↪️ Sent to ${channelMention(destId, "the new channel")}: [open the handoff](${card.url}). The agent there posts a summary first.`;
}

async function handleHandoffCommand(i: ChatInputCommandInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) return void (await i.reply({ content: "Only the owner can move a conversation.", flags: MessageFlags.Ephemeral }));
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  await i.editReply({ content: await doHandoff(i.channelId, i.options.getChannel("to", true).id, i.options.getString("note")) });
}

async function handleHandoffMenu(i: MessageContextMenuCommandInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) return void (await i.reply({ content: "Only the owner can move a conversation.", flags: MessageFlags.Ephemeral }));
  const pick = new ChannelSelectMenuBuilder()
    .setCustomId(`${HANDOFF_PREFIX}${i.channelId}:${i.targetId}`)
    .setPlaceholder("Send this conversation to…")
    .setChannelTypes(ChannelType.GuildText, ChannelType.PublicThread, ChannelType.GuildVoice);
  await i.reply({ content: "↪️ Pick the channel for this conversation (up to this message).", components: [new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(pick)], flags: MessageFlags.Ephemeral });
}

async function handleHandoffPick(i: ChannelSelectMenuInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) return void (await i.reply({ content: "Only the owner can move a conversation.", flags: MessageFlags.Ephemeral }));
  const [srcId = "", msgId] = i.customId.slice(HANDOFF_PREFIX.length).split(":");
  await i.update({ content: "↪️ Sending…", components: [] });
  await i.editReply({ content: await doHandoff(srcId, i.values[0] ?? "", null, msgId) });
}

const isBoardText = isQueueBoardText;
const boardTimers = new Map<string, NodeJS.Timeout>();
const boardChains = new Map<string, Promise<void>>();
const boardFinal = new Set<string>();
const stackBoardLastSig = new Map<string, string>();
const stackBoardLastWriteAt = new Map<string, number>();
const stackBoardMsg = new Map<string, Message>();

function isStackThreadChannel(channelId: string): boolean {
  return Object.values(stackRouter.tracker.threads).includes(channelId);
}

function stackBoardShouldWrite(channelId: string, agelessSig: string, now = Date.now()): boolean {
  return stackBoardLastSig.get(channelId) !== agelessSig || now - (stackBoardLastWriteAt.get(channelId) ?? 0) >= AGE_REPOST_MS;
}

/** Record an event (✅/❌/🛑 lines are kept as "finished") and re-render the board serialized on `boardChains`. */
async function editBoard(channelId: string, line: string): Promise<void> {
  const b0 = queueBoards.get(channelId);
  if (!b0) return;
  if (/\*\*(Done|Stopped):\*\*/.test(line)) b0.recent.push(line.trim().replace(/\*\*(Done|Stopped):\*\* /, ""));
  // Let the queue settle (the finished job is removed just before onDone).
  const { promise: settled, resolve: onSettled } = Promise.withResolvers<void>();
  setTimeout(onSettled, 50);
  await settled;
  const run = (boardChains.get(channelId) ?? Promise.resolve())
    .then(async () => {
      const b = queueBoards.get(channelId);
      if (!b || !b.msg.channel.isSendable()) return;
      const rendered = renderBoardWithComponents(channelId, b.recent);
      const isStack = isStackThreadChannel(channelId);
      if (rendered.text === b.text && (!isStack || !stackBoardShouldWrite(channelId, rendered.agelessSig))) return;
      const recent = await b.msg.channel.messages.fetch({ limit: 15 }).catch(() => null);
      const newestNonGuide = findNewestNonGuide(recent?.values() ?? [], client.user?.id, isChannelGuide);
      if (newestNonGuide?.id === b.msg.id) {
        const edited = await b.msg.edit({ content: rendered.text, components: rendered.rows, ...NO_PINGS }).catch(() => null);
        if (edited) {
          b.msg = edited;
          b.text = rendered.text;
          if (isStack) {
            stackBoardMsg.set(channelId, edited);
            stackBoardLastSig.set(channelId, rendered.agelessSig);
            stackBoardLastWriteAt.set(channelId, Date.now());
          }
          if (b.text.includes("Restart pending")) recordPendingBoard(STATE_DIR, channelId, b.msg.id);
          return;
        }
      }
      const fresh = await b.msg.channel.send({ content: rendered.text, components: rendered.rows, ...QUIET }).catch((e) => (log(`board post: ${(e as Error).message}`), null));
      if (!fresh) return; // b.text unchanged: the next call retries
      b.text = rendered.text;
      const old = b.msg;
      b.msg = fresh;
      if (isStack) {
        stackBoardMsg.set(channelId, fresh);
        stackBoardLastSig.set(channelId, rendered.agelessSig);
        stackBoardLastWriteAt.set(channelId, Date.now());
      }
      await boardDelete(() => old.delete()).catch(() => {});
      if (b.text.includes("Restart pending")) recordPendingBoard(STATE_DIR, channelId, b.msg.id);
    })
    .catch((e) => log(`board edit: ${(e as Error).message}`));
  boardChains.set(channelId, run);
  await run;
}
/** Board reprints running now; with boardTimers, /health reports them so a restart never cuts the 🏁 Finished post. */
let boardInflight = 0;
/** First time a reprint was requested and not yet run: a steady stream of messages must not hold the board back. */
const boardPendingSince = new Map<string, number>();
const BOARD_MAX_WAIT_MS = 3000;
/** Debounced: reprint the board below the newest message. `final` (after the last answer) closes it. */
function keepBoardLast(channelId: string, delay = 1200, final = false): void {
  if (!queueBoards.has(channelId)) return;
  if (final) boardFinal.add(channelId);
  const now = Date.now();
  const since = boardPendingSince.get(channelId) ?? now;
  boardPendingSince.set(channelId, since);
  const wait = Math.max(0, Math.min(delay, since + BOARD_MAX_WAIT_MS - now));
  clearTimeout(boardTimers.get(channelId));
  boardTimers.set(channelId, setTimeout(() => {
    boardTimers.delete(channelId);
    const asked = boardPendingSince.get(channelId) ?? Date.now();
    boardPendingSince.delete(channelId);
    const close = boardFinal.delete(channelId);
    boardInflight++;
    const run = (boardChains.get(channelId) ?? Promise.resolve()).then(() => reprintBoard(channelId, close, asked)).catch((e) => log(`board reprint: ${(e as Error).message}`)).finally(() => boardInflight--);
    boardChains.set(channelId, run);
  }, wait));
}
async function reprintBoard(channelId: string, close: boolean, asked = Date.now()): Promise<void> {
  const t0 = Date.now();
  const b = queueBoards.get(channelId);
  if (!b || !b.msg.channel.isSendable()) return void log(`board reprint skipped: ${b ? "channel not sendable" : "no board"} close=${close}`);
  const ch = b.msg.channel;
  const rendered = renderBoardWithComponents(channelId, b.recent);
  b.text = rendered.text;
  const recent = await ch.messages.fetch({ limit: 30 }).catch((e) => (log(`board fetch: ${(e as Error).message}`), null));
  const tFetch = Date.now();
  let action = "keep";
  const isStack = isStackThreadChannel(channelId);
  const newestNonGuide = findNewestNonGuide(recent?.values() ?? [], client.user?.id, isChannelGuide);
  if (newestNonGuide?.id === b.msg.id) {
    const unchanged =
      stripBoardAges(b.msg.content) === stripBoardAges(b.text) &&
      (!isStack || !stackBoardShouldWrite(channelId, rendered.agelessSig, t0));
    if (!unchanged) {
      // Edit in place when only the sticky Channel Guide sits below the board (prevents delete+repost thrashing).
      const edited = await b.msg.edit({ content: b.text, components: rendered.rows, ...NO_PINGS }).catch(() => null);
      if (edited) {
        action = "edit";
        b.msg = edited;
        if (isStack) {
          stackBoardLastSig.set(channelId, rendered.agelessSig);
          stackBoardLastWriteAt.set(channelId, Date.now());
          stackBoardMsg.set(channelId, edited);
        }
      } else {
        action = "post";
        const fresh = await ch.send({ content: b.text, components: rendered.rows, ...QUIET }).catch((e) => (log(`board post: ${(e as Error).message}`), null));
        if (fresh) {
          if (isStack) {
            stackBoardLastSig.set(channelId, rendered.agelessSig);
            stackBoardLastWriteAt.set(channelId, Date.now());
            stackBoardMsg.set(channelId, fresh);
          }
          { const prev = b.msg; await boardDelete(() => prev.delete()).catch(() => {}); }
          b.msg = fresh;
        } else action = "post-failed";
      }
    }
  } else {
    action = "post";
    const fresh = await ch.send({ content: b.text, components: rendered.rows, ...QUIET }).catch((e) => (log(`board post: ${(e as Error).message}`), null));
    if (fresh && isStack) {
      stackBoardLastSig.set(channelId, rendered.agelessSig);
      stackBoardLastWriteAt.set(channelId, Date.now());
      stackBoardMsg.set(channelId, fresh);
    }
    if (fresh) {
      { const prev = b.msg; await boardDelete(() => prev.delete()).catch(() => {}); }
      b.msg = fresh;
    } else action = "post-failed";
  }
  const tSend = Date.now();
  let stale = 0;
  for (const m of recent?.values() ?? []) {
    if (m.id !== b.msg.id && m.author.id === client.user?.id && isBoardText(m.content)) {
      stale++;
      await boardDelete(() => m.delete()).catch(() => {});
    }
  }
  const busy = [...queue.status().running, ...queue.status().queued].some((x) => jobKeys.get(x.id) === channelId);
  if (close && !busy) queueBoards.delete(channelId); // the 🏁 Finished board stays until the owner writes again
  if (b.text.includes("Restart pending")) recordPendingBoard(STATE_DIR, channelId, b.msg.id);
  log(`board ${action} ${b.msg.id} close=${close} final=${close && !busy} queuedMs=${t0 - asked} fetchMs=${tFetch - t0} sendMs=${tSend - tFetch} totalMs=${Date.now() - t0} staleDeleted=${stale}`);
}
/** After a job's answer is posted: board below it; after the last job, the final reprint closes it. */
async function boardToBottom(channelId: string): Promise<void> {
  keepBoardLast(channelId, 1500, true);
}

/**
 * A finished board (or one left by a restart or an older version) must not stay above new work: when the
 * owner writes and no queue is active, delete the bot's earlier boards and cut boards appended to answers.
 */
async function clearStaleBoards(msg: Message): Promise<void> {
  const older = await msg.channel.messages.fetch({ before: msg.id, limit: 30 }).catch(() => null);
  for (const m of older?.values() ?? []) {
    if (m.author.id !== client.user?.id || queueBoards.get(msg.channelId)?.msg.id === m.id) continue;
    if (isBoardText(m.content)) {
      if (stackBoardMsg.get(msg.channelId)?.id === m.id) {
        stackBoardMsg.delete(msg.channelId);
        stackBoardLastSig.delete(msg.channelId);
        stackBoardLastWriteAt.delete(msg.channelId);
      }
      await boardDelete(() => m.delete()).catch((e) => log(`stale board delete: ${(e as Error).message}`));
      continue;
    }
    const at = m.content.indexOf(`\n\n${BOARD_RULE}\n⏳ **Queue`);
    if (at > 0) await m.edit({ content: m.content.slice(0, at) }).catch((e) => log(`stale board strip: ${(e as Error).message}`));
  }
}

/** Messages posted by the conversation flow (kept for callers; the board no longer lives inside them). */
const ownPosts = new Set<string>();
function own<T extends Message | null | undefined>(m: T): T {
  if (m) {
    ownPosts.add(m.id);
    if (ownPosts.size > 500) ownPosts.delete(ownPosts.values().next().value!);
  }
  return m;
}

/**
 * `asOwner.restored`: a job saved before a restart (src/queuestate.ts), queued again with its saved text
 * and attachments. The record comes from the bridge's own 0600 state file.
 */
/** Card bot-author-verify: bot message id → original speaker id for messages the bridge re-posted as itself. */
const relayAuthors = new Map<string, string>();
/** Recent owner and bot messages where the reply goes, for the light prompt (oldest first); [] when Discord is slow. */
async function recentContext(msg: Message, target: SendableChannels): Promise<ContextLine[]> {
  // Review m8: the place the answer goes (a new thread has no history yet = no context); only the owner's and the
  // bot's own messages, so text from other people never reaches a prompt.
  const same = target.id === msg.channelId;
  const fetched = target.messages.fetch(same ? { limit: 12, before: msg.id } : { limit: 12 }).catch(() => null);
  const late = Promise.withResolvers<null>();
  const t = setTimeout(() => late.resolve(null), 1_500);
  const list = await Promise.race([fetched, late.promise]);
  clearTimeout(t);
  if (!list) return [];
  return [...list.values()]
    .filter((m) => m.id !== msg.id && m.content && !m.content.startsWith(`${WORKING} Working`) && (m.author.id === OWNER_ID || m.author.id === client.user?.id))
    .sort((x, y) => x.createdTimestamp - y.createdTimestamp)
    .map((m) => {
      // Voice transcripts are bot posts of the owner's words ("🎙️ from **Jeff**: *…*"): they are Jeff's lines.
      const spoken = relayAuthors.get(m.id) === OWNER_ID || /^🎙️ from \*\*/u.test(m.content);
      if (spoken) return { who: "Jeff", text: m.content.replace(/^🎙️ from \*\*[^*]*\*\*:\s*\*?/u, "").replace(/\*\s*$/u, "") };
      const isLight = m.author.id === client.user?.id && (lightIds.has(m.id) || isLightMessageText(m.content));
      return { who: m.author.id === OWNER_ID ? "Jeff" : "OMP", text: m.content, ...(isLight ? { light: true } : {}) };
    });
}

/** The live call for CallSpeaker (src/callspeech.ts): the speech server and VoiceChat's queue. */
const callVoice: CallVoice = {
  synthesize: (text) => synthesize(text),
  prepare: (file) => voicechat.prepareFile(file),
  queue: (ready, opts) => voicechat.queueReady(ready, opts),
  remove: (file) => rmSync(dirname(file), { recursive: true, force: true }),
  bargeIns: () => voicechat.bargeIns,
  log,
};

/**
 * After a call answer was played: transcript line and, when the call could not play it, the same 🔇 notes as today's
 * path under `replyTo` (`notes: false` for a partial answer that went to the agent).
 */
async function finishCall(speaker: CallSpeaker, target: SendableChannels, replyTo: Message, notes = true): Promise<void> {
  const r = await speaker.done().catch((e) => (log(`voice say: ${(e as Error).message}`), { said: [] as string[], notice: "failed" as const }));
  const ref = { reply: { messageReference: replyTo.id, failIfNotExists: false } };
  if (notes && r.notice === "failed") await target.send({ content: "🔇 I could not say this answer in the voice call (the call dropped or you left). The answer is above as text.", ...ref, ...QUIET }).catch(() => {});
  if (notes && r.notice === "missed") await target.send({ content: "🔇 You left the call before this answer was ready. The answer is above as text; I will say it when you rejoin the call within 15 minutes.", ...ref, ...QUIET }).catch(() => {});
  if (r.said.length) void transcriptLog(`🤖 **OMP:** ${r.said.join(" ")}`);
}

/** A started light run that the caller attaches its text handler to later (the voice front starts before routing). */
type LightRun = ((onText: (text: string) => void) => Promise<LightResult>) & { early?: EarlySpeech };

/**
 * Card jev-fast-router: one light reply streamed into Discord. true = answered; false = nothing kept (the light model
 * handed it back or failed): the caller runs today's path. A call turn sets `voice.spoke` when part of it was already
 * spoken before it went back (the caller then bridges instead of starting over).
 */
async function lightReply(msg: Message, target: SendableChannels, key: string, text: string, context: ContextLine[], voice?: { run: LightRun; t0: number; spoke?: boolean }): Promise<boolean> {
  const call = Boolean(voice);
  // Card jev-voice-warm-front: the voice front's early first sentence went out with this speaker and chunker.
  const early = voice?.run.early;
  const speaker = call ? (early?.speaker ?? new CallSpeaker(callVoice, { t0: voice!.t0 })) : null;
  const chunker = early?.chunker ?? new SentenceChunker();
  let streamedText = ""; // the untrimmed text the chunker saw (review: flushing the trimmed final text cut the last sentence)
  // Review: the voice front counts itself (startVoiceFront); only a run started here counts again.
  if (!voice) lightRunning++;
  const t0 = Date.now();
  let answered = false;
  const reply = { reply: { messageReference: msg.id, failIfNotExists: false } };
  const editor = new StreamEditor<Message>({
    post: async (content) => own(await target.send({ content, ...reply, ...NO_PINGS })),
    edit: (m, content) => m.edit({ content, ...NO_PINGS }),
    render: lightRender,
    everyMs: fastSettings.editEveryMs,
  });
  try {
    const run: LightRun = voice?.run ?? ((onText) => startLight(warmText, { prompt: lightPrompt(text, context, undefined, undefined, new Date()), onText }));
    // The router said light: the sentences the voice front wrote after its early first one are said now, in order.
    if (speaker && early) for (const s of early.take()) speaker.say(s);
    void statusReact.set(msg, jobReaction("running", WORKING));
    const r = await run((t) => {
      editor.update(t);
      streamedText = t;
      if (speaker) for (const s of chunker.push(t)) speaker.say(s);
    });
    // Owner live test 2026-11-11: the last (often the only) sentence is spoken now, not after the Discord edits
    // (rate limits held it back seconds).
    if (speaker && r.ok && !r.escalate) {
      const rest = chunker.flush(streamedText.length ? streamedText : r.text);
      if (rest) speaker.say(rest);
    }
    editor.stop();
    const streamed = await editor.finish();
    log(`fast: light ok=${r.ok} escalate=${r.escalate} firstText=${r.firstTextMs ?? "-"}ms run=${r.durationMs}ms edits=${editor.calls} model=${r.model ?? "?"} ${r.warm ? "warm" : "cold"}${r.error ? ` error=${r.error}` : ""}${r.detail ? ` (${r.detail})` : ""}`);
    // Review m11: bwrap or omp cannot start here (user namespaces off, missing binary): stop trying after 3 in a row.
    if (r.error && !r.firstTextMs && /^(?:spawn failed|output stream)|^omp exited \S+: bwrap:/.test(r.error)) {
      if (++lightSpawnFailures === 3) log("fast: light runs cannot start (3 failures in a row); fast replies are off until the bot restarts");
    } else lightSpawnFailures = 0;
    if (!r.ok || r.escalate) {
      // Today's path answers in full; a cut-off light text would only confuse.
      if (streamed) await streamed.delete().catch(() => {});
      if (speaker) {
        // Review: speech cannot be taken back. Say nothing more; the caller bridges to the agent's answer.
        speaker.stop();
        voice!.spoke = speaker.started;
        await speaker.queued();
        // A vetoed early front already wrote its transcript line (review round 3).
        if (!early?.vetoed) void finishCall(speaker, target, msg, false);
      }
      return false;
    }
    const model = r.model ?? fastSettings.lightModel;
    const final = lightFinal(r.text, model);
    let answer: Message | undefined = streamed;
    const edited = streamed && final !== null ? await streamed.edit({ content: final, ...NO_PINGS }).then(() => true, (e) => (log(`fast: final edit: ${(e as Error).message}`), false)) : false;
    if (edited) {
      answered = true; // the owner has the answer: never run today's path as well
      if (streamed) fmAnswerPosted(target.id, msg, [streamed.id]); // card fm-clean-channel: streamed quick answer
    }
    else {
      // Menus, tables, files, long answers, or a failed final edit: the full sender posts the answer. The streamed
      // text goes only after that worked; if the send throws, today's path answers instead (nothing is lost).
      const sink: SendSink = { messages: [], asks: [] };
      answer = await sendText(target, r.text, undefined, msg, call, undefined, audioName(text), [], t0, undefined, undefined, lightModelLabel(model), true, sink);
      answered = true;
      for (const m of sink.messages) noteLight(m);
      if (streamed) {
        const deleted = await streamed.delete().then(() => true, () => false);
        // In FIRSTMATE, fm-guard blocks deletes; annotate the draft in place so it never looks like a main-session reply.
        if (!deleted) {
          await streamed.edit({ content: `_(superseded by full quick-chat reply below)_\n\n- 🧠 ${lightModelLabel(model)}`, ...NO_PINGS }).catch(() => {});
          noteLight(streamed);
        }
      }
    }
    void statusReact.set(msg, jobReaction("done", WORKING));
    noteLight(answer);
    lightLog.add(key, text, r.text, model);
    if (speaker) {
      // Review: the gate stays closed until every sentence is queued in the call, so the next turn's speech comes after.
      await speaker.queued();
      void finishCall(speaker, target, answer ?? msg);
    }
    const spoken = prepareOutbound(extractAsk(r.text).text).messages.filter((m) => !m.paste).map((m) => m.content).join("\n");
    if (edited && answer && speakable(spoken)) void addSpeakButton(answer, spoken, audioName(text)); // streamed edit; sendText adds its own
    return true;
  } catch (e) {
    log(`fast: light failed${answered ? " after the answer was posted" : ""}: ${(e as Error).message}`);
    if (answered) {
      void statusReact.set(msg, jobReaction("done", WORKING));
      if (speaker) {
        await speaker.queued().catch(() => {}); // review: the gate opens only after every sentence is queued
        void finishCall(speaker, target, msg);
      }
      return true;
    }
    if (speaker) {
      speaker.stop();
      voice!.spoke = speaker.started;
      if (!early?.vetoed) void finishCall(speaker, target, msg, false);
    }
    editor.stop();
    const m = await editor.finish().catch(() => undefined);
    if (m) await m.delete().catch(() => {});
    return false;
  } finally {
    if (!voice) lightRunning--;
  }
}

/** A live voice-call turn's state (owner 2026-11-10: instant spoken answer instead of "One moment" + hold music). */
type CallState = CallTurn;

type FastInput = {
  msg: Message;
  target: SendableChannels;
  key: string;
  text: string;
  attachments: number;
  /** A live voice-call turn: answered by the voice front and spoken in the call. */
  call?: CallState;
  automatic: boolean;
  /** The owner chose this channel's model (/models, pinned model, stack model). */
  chosenModel: boolean;
  pinned: boolean;
  replied: boolean;
  /** Each message opens its own thread here: parts can never join (review m5). */
  newThread: boolean;
  /** Card trading-alerts-high-thinking: fast-chat disabled for this channel. */
  fastChatDisabled?: boolean;
};

/**
 * Start the voice front at once (before the router answers); its text goes to the handler attached later.
 * Card jev-voice-warm-front: in a call (`call`) its text also goes to an EarlySpeech; fastTurn allows it to say the
 * first complete sentence before the router answers; the router can still veto the rest.
 */
function startVoiceFront(text: string, context: Promise<ContextLine[]>, signal: AbortSignal, call?: { t0: number; target: SendableChannels; msg: Message }): LightRun {
  let handler: ((t: string) => void) | null = null;
  let latest = "";
  const early =
    call && fastSettings.speakEarly
      ? new EarlySpeech(callVoice, call.t0, { log: (line) => log(line), onVeto: (speaker) => void finishCall(speaker, call.target, call.msg, false) })
      : undefined;
  // Every other way out of the turn (skipped, unfinished, router failed, the turn ended) aborts: nothing more is said.
  // No-op once the light reply took the speech over (take()).
  if (early) signal.addEventListener("abort", () => early.veto(), { once: true });
  lightRunning++;
  const result: Promise<LightResult> = context
    .then((ctx) => {
      // Aborted while the context loaded (unfinished prompt, router failed): no process at all.
      if (signal.aborted) return { ok: false, text: "", escalate: false, error: "aborted", durationMs: 0 };
      const onText = (t: string) => (handler ? handler(t) : ((latest = t), early?.push(t)));
      return startLight(warmCall, { prompt: lightPrompt(text, ctx, undefined, undefined, new Date()), onText, signal, keepAfterMarker: true });
    })
    .then((r) => {
      // Before the router answered: the last sentence of a finished answer may still be spoken (once allowed); a front
      // that handed back or failed says nothing more of its own (the text before its marker included).
      if (!handler) {
        if (r.ok && !r.escalate) early?.push(latest || r.text, true);
        else early?.veto();
      }
      return r;
    })
    // Review: nobody may read this result (unfinished prompt, router failed): it never rejects (no unhandled rejection).
    .catch((e: unknown) => ({ ok: false, text: "", escalate: false, error: `voice front: ${(e as Error).message}`.slice(0, 300), durationMs: 0 }))
    .finally(() => lightRunning--);
  const run: LightRun = (onText) => {
    handler = onText;
    if (latest) onText(latest);
    return result;
  };
  if (early) run.early = early;
  return run;
}

/**
 * Say what the agent now does (the voice front's own sentence, else DEFAULT_ACK) while today's path works. `bridge`:
 * part of a light answer was already spoken, so the fallback sentence hands over instead of starting over.
 */
async function sayAck(o: FastInput, front: LightRun | null, abort: AbortController, bridge = false): Promise<void> {
  const call = o.call!;
  call.handled = true;
  const late = Promise.withResolvers<null>();
  const t = setTimeout(() => late.resolve(null), fastSettings.ackWaitMs);
  const r = front ? await Promise.race([front(() => {}).catch(() => null), late.promise]) : null;
  clearTimeout(t);
  abort.abort();
  const ack = r?.escalate && r.ack ? r.ack : bridge ? BRIDGE_ACK : DEFAULT_ACK;
  log(`fast: call ack (${r?.ack ? "voice front" : bridge ? "bridge" : "default"}) ${Date.now() - call.t0}ms after the transcript key=${o.key}`);
  // Never kept for a rejoin and no 🔇 notes: "I'm on it" is stale by then (review).
  const speaker = new CallSpeaker(callVoice, { t0: call.t0, ack: true });
  speaker.say(ack);
  await speaker.queued();
  void finishCall(speaker, o.target, o.msg, false);
}

/**
 * Card jev-fast-router: before today's path. "done" = answered (light reply) or joined to a held prompt;
 * "heavy" = run today's path with the same text; an object = today's path with the joined parts.
 * Live voice-call turns (owner 2026-11-10): the voice front starts with the router; a light answer is spoken
 * sentence by sentence, otherwise one sentence says what the agent now does and today's path runs in the background.
 */
async function fastTurn(o: FastInput): Promise<"done" | "heavy" | { text: string; joined: Message[] }> {
  const { msg, key, text } = o;
  const early = o.call ? earlyFronts.get(o.call) : undefined;
  if (restOfPrompt.has(key)) {
    early?.abort.abort(); // review: a skipped turn frees its voice front's light slot at once
    // The rest of a split call sentence says nothing: the first part's "One moment." already covers it.
    if (o.call && restOfPrompt.get(key)) o.call.handled = true;
    restOfPrompt.delete(key);
    return "heavy";
  }
  const skip =
    queue.draining() ? "bot is draining for a restart"
    : lightSpawnFailures >= 3 ? "light runs cannot start"
    : routerSkipReason({ text, attachments: o.attachments, chosenModel: o.chosenModel, pinned: o.pinned, refs: o.replied || REF_RE.test(text), automatic: o.automatic, fastChatDisabled: o.fastChatDisabled }, fastSettings.maxChars);
  if (skip) {
    early?.abort.abort();
    log(`fast: today's path (${skip}) key=${key}`);
    return "heavy";
  }
  const contextP = recentContext(msg, o.target);
  const abort = early?.abort ?? new AbortController();
  const front = early?.front ?? (o.call && lightRunning < LIGHT_MAX ? startVoiceFront(text, contextP, abort.signal, { t0: o.call.t0, target: o.target, msg }) : null);
  // Card jev-voice-warm-front (review): only here (the place's gate held, every skip check passed, not a split
  // sentence's rest or a joined hold) may the voice front speak before the router answers.
  const speech = front?.early;
  if (speech && fastSettings.speakEarly)
    void contextP.then((ctx) => {
      // Review: a next part already waiting at the gate is the rest of this prompt (restOfPrompt): never speak early.
      const block = fastGates.count(key) > 1 ? "the next part is already queued" : speakEarlyBlock(text, ctx);
      if (block) log(`fast: call front waits for the router (${block}) key=${key}`);
      else speech.allow();
    }, () => {});
  const [d, context] = await Promise.all([decideRoute(text, { fetchFn: judgeFetch, keyFn: routerKey, timeoutMs: fastSettings.timeoutMs, minConfidence: fastSettings.minConfidence }), contextP]).catch((e: unknown) => {
    abort.abort(); // review: no voice front left running when routing fails
    throw e;
  });
  const asked = botAsked(context);
  log(`fast: tier=${d.tier} by=${d.by} conf=${d.confidence} ms=${d.ms} wait=${d.wait_for_complete_input}${asked ? " botAsked" : ""}${o.call ? " call" : ""}${d.detail ? ` (${d.detail})` : ""} key=${key}`);
  // A later message of this place is already waiting at the gate: the owner sent more while the router decided.
  // Holding now would only delay both (that message cannot join a hold it is queued behind); they run in order.
  if (d.wait_for_complete_input && fastSettings.settle && !o.newThread && fastGates.count(key) <= 1) {
    // Half a sentence gets no spoken answer. An early first sentence gets no bridge here either: the owner is still
    // talking (review round 3); today's start comes when the hold ends.
    abort.abort();
    // No reaction while held (review M2): a crash then leaves the message unmarked, so the restart replay finds it.
    if (o.call) callHolds.add(key);
    const held = await settle.hold(key, text, o.call ? fastSettings.settleCallQuietMs : fastSettings.settleQuietMs, fastSettings.settleMaxMs).finally(() => callHolds.delete(key));
    return held.refs.length ? { text: held.text, joined: held.refs } : "heavy";
  }
  // Unfinished but not held (the next part is already queued, or holds are off): never a light answer to half a prompt,
  // and the part already waiting behind it is the rest of this prompt: it goes to today's path too (review 3).
  if (d.wait_for_complete_input) {
    if (fastGates.count(key) > 1) restOfPrompt.set(key, Boolean(o.call));
    // Review (card jev-voice-warm-front): the front already said a first sentence: the bridge sentence, not "One moment."
    speech?.veto();
    if (o.call && speech?.speaker.started) {
      await sayAck(o, front, abort, true);
      return "heavy";
    }
    abort.abort();
    return "heavy";
  }
  // The bot's last message asked something: this is probably the answer, and only the agent that asked can use it.
  const light = d.tier === "light" && !asked;
  if (o.call) {
    switch (callPlan({ routerFailed: d.by === "fallback", front: Boolean(front), light })) {
      case "start":
        // A router that failed or was slow is not a decision: today's start ("One moment." + hold), today's path.
        // Review (card jev-voice-warm-front): after a first sentence the front already said, the bridge sentence.
        speech?.veto();
        if (speech?.speaker.started) {
          await sayAck(o, front, abort, true);
          return "heavy";
        }
        abort.abort();
        return "heavy";
      case "light": {
        o.call.handled = true;
        const voice = { run: front!, t0: o.call.t0, spoke: false };
        if (await lightReply(msg, o.target, key, text, context, voice)) return "done";
        await sayAck(o, front, abort, voice.spoke);
        return "heavy";
      }
      case "ack": {
        // Router veto (card jev-voice-warm-front): nothing more of the front's own answer; a first sentence it already
        // said gets the bridge sentence instead of a fresh "I'm on it".
        speech?.veto();
        await sayAck(o, front, abort, speech?.speaker.started ?? false);
        return "heavy";
      }
    }
  }
  if (!light || lightRunning >= LIGHT_MAX) return "heavy";
  return (await lightReply(msg, o.target, key, text, context)) ? "done" : "heavy";
}
/** An owner turn as handle() receives it (menus, voice, Undo, restored jobs, router copies). */
type HandleTurnInput = { authorId: string; text: string; fromVoice?: boolean; fromQuestions?: boolean; fromMasterQueue?: boolean; askSetId?: string; askCardId?: string; askCardIds?: string[]; askMeta?: AskRouteMeta; noMarkQueued?: boolean; attachments?: { name: string; url: string }[]; restored?: boolean; live?: boolean; auto?: boolean; shadowNudge?: boolean; advisorReask?: boolean; dispatch?: { outcome: "enqueued" | "busy-pane" | "ignored" }; menuIds?: string[]; restarts?: number; replaces?: SavedJob ; callState?: CallState; quote?: string };
/** Card discord-quote-reply-context: the replied-to message as quote input, fetched by id (works after a voice swap). */
async function fetchQuoted(channelId: string, messageId: string): Promise<{ content: string; author: string; self: boolean; url: string } | null> {
  const ch = await client.channels.fetch(channelId).catch(() => null);
  const ref = ch?.isTextBased() ? await ch.messages.fetch(messageId).catch(() => null) : null;
  if (!ref) return null;
  const self = ref.author.id === client.user?.id || ref.author.id === OWNER_ID;
  const isLight = ref.author.id === client.user?.id && (lightIds.has(ref.id) || isLightMessageText(ref.content));
  const author = self
    ? (ref.author.id === OWNER_ID ? "the owner" : isLight ? "the quick-chat responder (no tools, separate from main session)" : "the bot")
    : `${ref.webhookId ? "webhook" : ref.author.bot ? "bot" : "user"} ${ref.author.username}`;
  return { content: messageText({ content: ref.content, embeds: ref.embeds, attachmentNames: [...ref.attachments.values()].map((x) => x.name) }), author, self, url: ref.url };
}

/** Quote blocks of FIRSTMATE messages routed to a stack or job, by source message id (read once by the forward). */
const routedQuotes = new Map<string, string>();

/**
 * Card jev-fast-router (review round 2): the fast step's per-place gate is released when the turn was enqueued or
 * answered, and here on every other way out (an early return or an exception), so a place never stalls.
 */
async function handle(msg: Message, asOwner?: HandleTurnInput): Promise<void> {
  const gate: { release?: () => void } = {};
  try {
    await handleTurn(msg, asOwner, gate);
  } finally {
    gate.release?.();
  }
}

async function handleTurn(
  msg: Message,
  // `live`: a router copy of an owner message that arrived just now (restored: true only skips its markQueued);
  // it runs during the maintenance pause like the owner message itself. `auto`: a turn the bot starts by itself;
  // it waits for ▶️ Resume (card pause-resume-emergency, maintpause.bypassesPause).
  asOwner?: HandleTurnInput,
  gate: { release?: () => void } = {},
): Promise<void> {
  // Owner 2026-10-19: owner turns (menus, voice, Undo, restored jobs) in a pinned-model channel go to that model.
  if (asOwner && routePinned(msg.channel, asOwner.text)) return;
  // Provenance: only the owner's own account (not a bot, webhook or system message) is routed.
  // Messages the bridge itself produced (bot user, relay webhooks, self-tests) never are.
  const prov = asOwner ? "owner" : messageProvenance({
    authorId: msg.author.id,
    isBot: msg.author.bot,
    isWebhook: Boolean(msg.webhookId),
    isSystem: msg.system || (msg.type !== MessageType.Default && msg.type !== MessageType.Reply),
    botUserId: client.user?.id,
  });
  if (prov !== "owner") {
    if (prov === "other" && msg.author.id !== client.user?.id) log(`ignored message from ${msg.author.id} (not owner)`);
    return;
  }
  void noteOwnerAnswer(msg, asOwner);
  const isDM = msg.channel.type === ChannelType.DM;
  const isThread = msg.channel.isThread();
  const origChannelId = msg.channelId;
  const parentId = msg.channel.isThread() ? msg.channel.parentId : null;
  const authorId = asOwner?.authorId ?? speakerId(msg.id, msg.author.id, relayAuthors);
  // Card bot-author-verify: an owner-gated run needs the owner's own id (never the bot/app id of a re-post).
  const source = turnSource(authorId);
  if (source.kind !== "owner") {
    log(`refused run on ${msg.id}: ${source.reason} (not the owner; no owner preamble)`);
    return;
  }
  let text = asOwner ? asOwner.text : msg.content.trim();
  // 📨 Queued (src/queued.ts): the message the owner replied to; read here, before a voice swap replaces `msg`.
  const replyRef = asOwner ? undefined : msg.reference?.messageId;
  const replyChannelId = asOwner ? undefined : msg.reference?.channelId; // card discord-quote-reply-context: fetch by id after a voice swap
  if (replyRef) {
    void clearStoppedButtonsOnQuoteSteer({
      msg,
      ownerId: OWNER_ID,
      stoppedJobs: undoJobs,
      fetchMessage: (id) => ("messages" in msg.channel ? msg.channel.messages.fetch(id).catch(() => null) : Promise.resolve(null)),
      log,
    });
  }
  // Mirrored Herdr tab channels: never typed into the pane (see src/mirror.ts).
  // Owner 2026-10-30: a pane thread in 🧵 jobs (thread-only entry) is the pane's own channel, not a thread under it.
  const paneRoute = msg.guildId === GUILD_ID ? mirror.resolve(msg.channelId, parentId) : { entry: undefined, threadId: isThread ? msg.channelId : null };
  const mirrored = paneRoute.entry;
  const threadId = mirrored ? paneRoute.threadId : isThread ? msg.channelId : null;
  // P12: the owner may reply in a triage thread under #omp-alerts (a post-only channel): the run continues there.
  const triageThread = isThread && msg.guildId === GUILD_ID && triage.isThread(msg.channelId);
  const msgInfo = {
    authorId,
    authorIsBot: asOwner ? false : msg.author.bot || Boolean(msg.webhookId),
    guildId: msg.guildId,
    channelId: msg.channelId,
    isDM,
    isThread,
    parentId,
  };
  // 🔓-unrestricted-qwen channels (owner 2026-10-19, "remove the sandbox there too"): trusted turns pinned to Qwen.
  const pinnedQwen = mirrored || triageThread ? null : unrestrictedRoute(msgInfo, CONFIG.unrestrictedChannelIds);
  // Card trading-alerts-listen: the owner's messages in a listening alert channel (#trading-alerts) run on its stack.
  const alertListen = mirrored || triageThread || pinnedQwen ? null : alertListenRoute(msgInfo, ALERT_CHANNELS);
  const r = mirrored
    ? null
    : triageThread
    ? { kind: "thread" as const, cwd: TRIAGE_CWD, channelName: "omp-alerts" }
    : pinnedQwen ?? alertListen ?? route(msgInfo);
  // Card fm-12h-triage (owner 2026-11-29): #🔐-auth-drops is no session channel. The owner's message there (text,
  // screenshot, voice) goes to the job that posted the sign-in, else FIRSTMATE (src/authdrops.ts).
  if (!asOwner && !mirrored && (msg.channelId === AUTH_DROPS_CHANNEL_ID || parentId === AUTH_DROPS_CHANNEL_ID)) {
    await authDropsTurn(msg, text, authorId, replyRef);
    return;
  }
  if (r?.kind === "ignore") {
    if (r.reason === "not-owner" || r.reason === "bot") log(`ignored message from ${msg.author.id} (${r.reason})`);
    else if (asOwner) log(`ignored owner turn on ${msg.id} in ${msg.channelId} (${r.reason})${asOwner.askSetId ? ` ask=${asOwner.askSetId}` : ""}`);
    return;
  }

  if (asOwner && !asOwner.restored && text.startsWith("!")) return;
  if (text === "/queue" || text === "!queue") {
    const ch = msg.channelId;
    const rendered = renderBoardWithComponents(ch, []);
    const sent = await msg.reply({ content: rendered.text, components: rendered.rows, ...QUIET }).catch(() => null);
    if (sent) {
      queueBoards.set(ch, { msg: sent, text: sent.content, recent: [] });
      if (isStackThreadChannel(ch)) {
        stackBoardMsg.set(ch, sent);
        stackBoardLastSig.set(ch, rendered.agelessSig);
        stackBoardLastWriteAt.set(ch, Date.now());
      }
    }
    return;
  }
  if (text === "!stacks") {
    await msg.reply({ content: stackRouter.statusText(), ...QUIET });
    return;
  }
  if (text === "!status") {
    await msg.reply({ ...statusReply(), ...QUIET });
    return;
  }
  const deny = text.match(/^!deny\s+([a-z2-9]{8})$/i);
  if (deny) {
    const id = deny[1]!.toLowerCase();
    const r = approvals.deny(id, "the owner in Discord");
    if (r === "cancelled") onOwnerStepChanged();
    const reply = {
      cancelled: "Cancelled. Nothing ran.",
      running: "Too late: it was already approved with the password and has started.",
      unknown: "No pending approval with that id.",
    }[r];
    await msg.reply({ content: `\`${id}\`: ${reply}`, ...QUIET });
    return;
  }

  let target: SendableChannels;
  let key: string;
  let threadUrl: string;
  let where: string;
  let transientThread: { id: string; archived: boolean | null; setArchived: (v: boolean, reason?: string) => Promise<unknown> } | undefined;
  let cwd: string;
  if (mirrored) {
    if (!msg.channel.isSendable()) return;
    target = msg.channel;
    key = threadId ?? `mirror-${mirrored.channelId}`; // queue key: one run per channel/thread at a time
    cwd = "";
    threadUrl = `https://discord.com/channels/${GUILD_ID}/${msg.channelId}`;
    where = `#${mirrored.name}`;
    const stackOfThread = stackRouter.stackByThread(threadId);
    if (text === "!new" && stackOfThread) {
      const k = qwenSessionKey(stackSessionKey(stackOfThread.name), models.resolveOverride(modelOverrides, msg.channelId, parentId));
      resetSession(k);
      await msg.reply({ content: `Started a fresh session for the ${stackOfThread.emoji} ${stackOfThread.name} stack (\`${k}\`).`, ...QUIET });
      return;
    }
    if (text === "!new") {
      const side = sideSessionKey(mirrored, threadId);
      resetSession(side);
      await msg.reply({ content: `Started a fresh side session (\`${side}\`). The pane's own session is unchanged.`, ...QUIET });
      return;
    }
  } else if (!r) {
    return;
  } else if (r.kind === "new-thread" && msg.channel.type === ChannelType.GuildVoice) {
    // Owner 2026-10-21: a voice channel's text chat cannot hold threads (Discord), so a mapped
    // voice channel (e.g. 📺-fx-video) gets its replies directly in that chat, one run at a time.
    if (!msg.channel.isSendable()) return;
    target = msg.channel;
    key = `voice-${msg.channelId}`;
    threadUrl = `https://discord.com/channels/${GUILD_ID}/${msg.channelId}`;
    where = `#${r.channelName}`;
    cwd = r.cwd;
  } else if (r.kind === "new-thread") {
    if (msg.channel.type !== ChannelType.GuildText) return;
    // A restored job (P1) already has its thread: use it again.
    const old = msg.hasThread ? await msg.channel.threads.fetch(msg.id).catch(() => null) : null;
    const thread =
      old ??
      (await msg.startThread({
        name: threadName(text || msg.attachments.first()?.name || "omp task"),
        autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      }));
    target = thread;
    key = thread.id;
    threadUrl = `https://discord.com/channels/${GUILD_ID}/${thread.id}`;
    // Owner 2026-10-23: reply threads in alert channels (#needs-you, alert feeds) are transient.
    if (msg.channelId === NEEDS_YOU_CHANNEL_ID || ALERT_CHANNELS[msg.channelId]) transientThread = thread;
    where = `#${r.channelName}`;
    cwd = r.cwd;
  } else if (r.kind === "thread") {
    if (!msg.channel.isSendable()) return;
    target = msg.channel;
    key = msg.channelId;
    threadUrl = `https://discord.com/channels/${GUILD_ID}/${msg.channelId}`;
    where = `#${r.channelName}`;
    cwd = r.cwd;
  } else {
    if (!msg.channel.isSendable()) return;
    target = msg.channel;
    key = `dm-${msg.channelId}`;
    threadUrl = `https://discord.com/channels/@me/${msg.channelId}`;
    where = "DM";
    cwd = r.cwd;
    if (text === "!new") {
      resetSession(key);
      await msg.reply({ content: "Started a fresh session for this DM.", ...QUIET });
      return;
    }
  }
  // Spoken messages are answered wherever the owner last wrote (src/voicechat.ts).
  // A routed copy in a stack thread (restored turn) does not move spoken turns away from FIRSTMATE.
  // Card autogrind-auto-decider (review): a bot-made turn (`auto`: auto-decided answers, reask feed-back) is no sign of
  // where the owner is, so it never moves his spoken turns.
  if (!asOwner?.auto && !(asOwner?.restored && threadId && stackRouter.stackByThread(threadId))) lastOwnerChannelId = target.id;

  if (!text && msg.attachments.size === 0) return;
  const origMsgId = msg.id;
  let voiceSwappedAndDeleted = false;
  // Voice messages: transcribe locally, show the transcript, use it as the typed message.
  const voice = asOwner ? [] : [...msg.attachments.values()].filter((a) => isVoice(a));
  let spoken = "";
  for (const v of voice) {
    try {
      const t = await transcribe(v.url);
      spoken += (spoken ? "\n" : "") + t;
    } catch (e) {
      log(`voice: ${(e as Error).message}`);
      await target.send({ content: "⚠️ I couldn't transcribe that voice message. Please type it instead.", ...NO_PINGS });
      return;
    }
  }
  if (voice.length) {
    if (!spoken) {
      await target.send({ content: "🎙️ I couldn't hear any speech in that voice message.", ...QUIET });
      return;
    }
    // Owner 2026-10-15: swap the voice message for its transcript as soon as it is transcribed. The transcript
    // message then carries the ⏳/✅ reactions, ⚙️ Working, Stop/Undo and the answer's reply link.
    // Guild only (bots can't delete DM messages); only when the message is nothing but voice.
    // Card voice-long-transcript (2026-10-31): long transcripts go out in <=2000-char parts, and a failed
    // header post never drops the run: the full transcript always reaches the agent.
    const parts = voiceHeaderParts(msg.member?.displayName ?? msg.author.globalName ?? msg.author.username, spoken);
    text = text ? `${text}\n${spoken}` : spoken;
    const swap = voice.length === msg.attachments.size && !msg.content.trim() && msg.inGuild();
    const src = msg;
    const posted = await postVoiceHeader(parts, {
      first: async (c) => (swap ? own(await target.send({ content: c, ...QUIET })) : (await src.reply({ content: c, ...QUIET }), null)),
      rest: async (c) => void (await target.send({ content: c, ...QUIET })),
      notice: async (c) => void (await target.send({ content: c, ...NO_PINGS })),
      log,
    });
    if (swap && posted) {
      // Owner 2026-11-22 (card fm-no-deletes-all): FIRSTMATE never deletes messages; skip delete to avoid fm-guard warns.
      if (msg.channelId !== FIRSTMATE_CHANNEL_ID) {
        await msg.delete().then(() => { voiceSwappedAndDeleted = true; }).catch((e) => log(`voice source delete: ${(e as Error).message}`));
      }
      relayAuthors.set(posted.id, authorId);
      if (relayAuthors.size > 500) relayAuthors.delete(relayAuthors.keys().next().value!);
      msg = posted;
    }
  }
  // Card mq-routed-list-gaps: the owner's own words (typed + transcript) for the Master queue Routed row, before context is added.
  let ownerWords = text;
  const hadVoiceAttachment = voice.length > 0;
  let closedMenuPick = false;
  const attachments = asOwner ? (asOwner.attachments ?? []) : [...msg.attachments.values()].filter((a) => !isVoice(a)).map((a) => ({ name: a.name, url: a.url }));
  // Owner 2026-10-31 (card reply-answers-menu): a reply (typed or voice) to an open question menu = "✏️ Other" with that text.
  if (!asOwner && replyRef && text && (await answerByReply(msg, target, replyRef, text, authorId))) return;
  // Owner 2026-10-31 (card voice-answer-closes-menu): a voice turn or typed text without a reply may still answer an open menu.
  if (text && ((!asOwner && !replyRef) || asOwner?.fromVoice || asOwner?.fromMasterQueue) && (await answerByMatch(msg, target, text, authorId, Boolean(asOwner?.fromVoice || voice.length), parentId, asOwner?.fromVoice === true))) return;
  // Card discord-closed-menu-reply: "1" typed under a menu that lost its buttons goes to the run with that menu's question.
  if (text && !replyRef && !asOwner && !menuCandidates(asks.openSets(), [msg.channelId, parentId]).length) {
    const ctx = closedMenuContext(text, asks.closedSets(), [msg.channelId, parentId], GUILD_ID);
    if (ctx) {
      log(`ask: typed pick "${text.trim().slice(0, 20)}" mapped to a closed menu (context added)`);
      text = ctx;
      closedMenuPick = true;
    }
  }
  // Card mq-all-owner-prompts-log: record every genuine direct owner prompt (after ignore/control/menu filters, before routing).
  const isFmRoot = Boolean(mirrored && !threadId && mirrored.channelId === FIRSTMATE_CHANNEL_ID);
  if (!asOwner && shouldRecordOwnerPrompt({
    authorId,
    ownerId: OWNER_ID,
    isBot: false,
    isWebhook: Boolean(msg.webhookId),
    isSystem: msg.system,
    closedMenuPick,
    text: ownerWords,
    attachmentCount: attachments.length + (hadVoiceAttachment ? 1 : 0),
  })) {
    const directStack = mirrored && threadId ? stackRouter.stackByThread(threadId) : alertListen?.stack ? stackRouter.stack(alertListen.stack) : undefined;
    const origin: OwnerPromptOrigin = isFmRoot ? "firstmate" : directStack ? "stack" : mirrored ? "job" : isDM ? "dm" : "channel";
    const jobCard = mirrored && !directStack && !isFmRoot ? cardForMirroredPane(mirrored.paneId, mirrored.tab) : undefined;
    const chLabel = isDM ? "DM" : promptChannelName(origChannelId, mirrored?.name ?? (r && "channelName" in r ? r.channelName : undefined));
    const parentName = isThread && "parent" in msg.channel ? msg.channel.parent?.name : undefined;
    const isTradingCh =
      directStack?.name.toLowerCase() === "trading" ||
      alertListen?.stack?.toLowerCase() === "trading" ||
      isTradingChannel(origChannelId, [chLabel, mirrored?.name, parentName]) ||
      Boolean(jobCard && isTradingCard(jobCard));
    const directOverride = pinnedQwen ? models.UNRESTRICTED_MODEL : models.resolveOverride(modelOverrides, msg.channelId, parentId ?? origChannelId);
    const noSummarize = Boolean(pinnedQwen || isolatedTag(directOverride));
    recordOwnerPrompt(
      {
        id: origMsgId,
        aliases: origMsgId !== msg.id ? [origMsgId, msg.id] : [msg.id],
        at: msg.createdTimestamp || Date.now(),
        origin,
        sourceChannelId: origChannelId,
        sourceChannelName: chLabel,
        sourceUrl: msg.url,
        ...(voiceSwappedAndDeleted ? { sourceDeleted: true } : {}),
        text: ownerWords,
        voice: hadVoiceAttachment,
        attachments: attachments.map((a) => a.name),
        forcePrivate: isTradingCh,
        ...(noSummarize ? { noSummarize: true } : {}),
        ...(directStack
          ? { stack: directStack.name, stackEmoji: directStack.emoji, destChannelId: msg.channelId, destChannelName: `#${directStack.name} stack`, destUrl: msg.url }
          : isTradingCh
            ? { stack: "trading" }
            : {}),
        ...(!directStack && mirrored && !isFmRoot ? { destChannelId: msg.channelId, destChannelName: chLabel, destUrl: msg.url } : {}),
        ...(jobCard ? { cardId: jobCard.id } : {}),
      },
      isFmRoot,
    );
  }
  // FIRSTMATE router (src/router.ts): a new owner message in the FIRSTMATE channel may go to a domain stack thread.
  if (isFmRoot) {
    if (await routeFirstmate(msg, text, attachments, asOwner, replyRef, parentId)) return;
    // Stayed in FIRSTMATE: safe to run deferred Haiku summary now that trading-stack routing did not claim it.
    maybeSummarizeOwnerPrompt(msg.id);
  }
  // A stack thread under FIRSTMATE: the stack's own OMP session and work folder (never the pane's session).
  const stack = mirrored && threadId ? stackRouter.stackByThread(threadId) : alertListen?.stack ? stackRouter.stack(alertListen.stack) : undefined;
  // /models override: the thread's own, else its parent channel's. Qwen (unrestricted) runs here like any other
  // model: trusted tools, ~/.omp/agent (owner 2026-10-19). 🔓-unrestricted-qwen channels are always Qwen.
  const override = pinnedQwen ? models.UNRESTRICTED_MODEL : models.resolveOverride(modelOverrides, msg.channelId, parentId);
  const routed = stack ? stackRouter.routedFor(msg.id) : undefined;
  if (stack) {
    cwd = stack.cwd;
    where = `#${mirrored?.name ?? alertListen?.channelName ?? "?"} › ${stack.emoji} ${stack.name} stack`;
  }
  // Card trading-alerts-listen: a reply to an alert carries the alert's text, so "Portfolio? Huh?" makes sense.
  if (alertListen?.stack && !asOwner && replyRef) {
    const ref = await msg.fetchReference().catch(() => null);
    text = alertReplyContext(text, ref ? { content: ref.content || ref.embeds.map((e) => [e.title, e.description].filter(Boolean).join("\n")).join("\n"), isBot: ref.author.bot || Boolean(ref.webhookId) } : null, alertListen.channelName ?? "trading-alerts");
  }
  const label = `${where} ${threadName(text || "attachment").slice(0, 60)}`;
  // Card discord-quote-reply-context: a quote-reply in any other run carries the quoted message as a prompt block.
  // `text` stays the owner's own words (Queued refs, effort keyword, previews); only the agent prompt gets the quote.
  let quote = asOwner?.quote ?? "";
  if (!alertListen?.stack && replyRef && replyChannelId) quote = quoteReplyBlock(await fetchQuoted(replyChannelId, replyRef));
  // One id per owner run: OMP_GATE_RUN for the agent, `by: run:<id>` on cards it changes (fm), `&by=` in the dashboard link.
  const fmRun = randomBytes(6).toString("hex");
  // Card model-fable-vertex-only + card discord-stack-reply-no-90s-fable-block:
  // No override in a vertex/vertex-ui stack thread = Fable 5.2 (default model when its week is used up or the cached
  // live Fable probe failed). Resolve synchronously (stale-while-revalidate) and refresh any stale/missing probe in
  // the background so a slow/hanging omp probe NEVER blocks turn acknowledgment (⚙️ Working… / ⏳ Queued).
  const { model: baseModel } = models.resolveTurnStackModel(stack?.name, override, OMP_BIN);
  const baseSessKey = qwenSessionKey(stack ? stackSessionKey(stack.name) : key, baseModel);
  // Card answer-shadow-advisor-reask: escalate eligible answer-shadow misses to the configured pooled advisor model + --advisor.
  // Check the session's stored model too so an isolated /resume or stored session never leaks to a pooled advisor provider.
  const storedForAdvisor = asOwner?.advisorReask && (!mirrored || stack)
    ? (() => {
        const latest = newestSessionFile(sessionDir(baseSessKey));
        return latest ? storedModel(latest) : undefined;
      })()
    : undefined;
  const advisorTurn = asOwner?.advisorReask ? resolveAdvisorReaskTarget({ channelModel: baseModel, storedModel: storedForAdvisor }) : null;
  const useAdvisorTurn = Boolean(advisorTurn?.eligible);
  if (asOwner?.advisorReask && !useAdvisorTurn) {
    if (asOwner.dispatch) asOwner.dispatch.outcome = "busy-pane";
    return;
  }
  const advisorEffort = useAdvisorTurn && advisorTurn?.eligible ? (advisorTurn.thinking ?? null) : null;
  const model = useAdvisorTurn && advisorTurn?.eligible && advisorTurn.model ? advisorTurn.model : baseModel;
  // Qwen turns use their own session, so a later Claude turn never loads Qwen's transcript (protects the Claude login).
  const sessKey = qwenSessionKey(stack ? stackSessionKey(stack.name) : key, model);
  const followUp = hasSession(sessKey);
  let planRun = false; // /mode plan was on for this run: its answer gets Approve/Reject buttons
  let askedEffort: string | null = null; // card discord-prompt-effort-keyword: effort the prompt asked for (this turn only)
  if (stack) {
    try {
      ensureStackMemory(stack); // card agent-coordination-protocol: the stack memory file exists before the run reads it
    } catch (e) {
      log(`stack memory ${stack.name}: ${(e as Error).message}`);
    }
  }
  const stackHeader = stack
    ? stackPreamble(stack, routed?.decision ?? { stack: stack.name, by: "inherit", confidence: 1, detail: "typed in the stack thread" }, routed?.sourceUrl ?? threadUrl)
    : mirrored?.channelId === FIRSTMATE_CHANNEL_ID && text.trim().split(/\s+/).length > 3
      ? firstmateNoWorkPreamble()
      : "";
  // Card discord-side-run-duplicates-job-pane: never start a second omp in a live job pane's folder; refuse with a reply.
  if (mirrored && !stack) {
    const d = await mirror.decide(mirrored.channelId, threadId, FIRSTMATE_CHANNEL_ID).catch(() => null);
    if (d?.mode === "busy") {
      // Card answer-shadow-advisor-reask (TOCTOU): if the pane became busy before dispatch, signal fallback cleanly
      // without posting QUEUED_NOTE chrome so runAnswerShadow falls through to the plain shadow nudge (with shadowLine).
      if (asOwner?.advisorReask) {
        if (asOwner.dispatch) asOwner.dispatch.outcome = "busy-pane";
        return;
      }
      // Card discord-queue-for-job (owner 2026-11-03): queue for the job pane instead of refusing.
      log(`mirror: queued for live job pane ${d.entry.machine}:${d.entry.paneId} (${d.cwd})`);
      const note = await msg.reply({ content: asOwner?.auto || d.entry.boat ? QUEUED_NOTE : STEERING_NOTE, ...QUIET }).catch(() => null);
      const extra = attachments.length ? `\n\nAttachments:\n${attachments.map((a) => `- ${a.name}: ${a.url}`).join("\n")}` : "";
      // Auto-decided bot turns must carry bot: true so they never bypass unfocused-pane or pause guards.
      const queued = jobQueue.add(d.entry.paneId, { messageId: msg.id, channelId: mirrored.channelId, noteId: note?.id ?? null, url: msg.url, text: `${quote}${text}${extra}`, ...(asOwner?.auto ? { bot: true } : {}), ...(asOwner?.shadowNudge ? { kind: "shadow" as const } : {}) });
      if (queued && !asOwner?.auto && !asOwner?.shadowNudge) {
        if (pendingPaneOwnerAsks.size >= 200) {
          const oldest = pendingPaneOwnerAsks.keys().next().value;
          if (oldest !== undefined) pendingPaneOwnerAsks.delete(oldest);
        }
        pendingPaneOwnerAsks.set(msg.id, {
          channelId: mirrored.channelId,
          askText: ownerWords,
          msgId: msg.id,
          isVoice: asOwner?.fromVoice === true || hadVoiceAttachment,
          isMenuPick: closedMenuPick || Boolean(asOwner?.menuIds?.length),
          at: Date.now(),
        });
      }
      if (queued && asOwner?.dispatch) asOwner.dispatch.outcome = "enqueued";
      trackMirrorPane(d.entry.paneId, mirrored.channelId, "queued");
      void jobQueue.tick();
      void statusReact.set(msg, "📨");
      return;
    }
  }
  // Card jev-fast-router (owner plan 2026-11-10): a casual message gets a streamed light reply; an unfinished one
  // waits for its other parts. Anything else (and any router or light failure) continues below unchanged.
  // Card trading-alerts-high-thinking: per-channel pinned thinking (no auto) and fast-chat disable.
  // Use origChannelId (before any voice-message swap into a newly created thread) so parent channel overrides apply.
  const channelPolicy = channelRunOverrides(origChannelId, parentId, CONFIG);
  const pinnedThinking = isolatedTag(model) ? null : (channelPolicy.thinking ?? null);
  let fastGate: { ready: Promise<void>; release: () => void } | undefined;
  let lightNote = "";
  const call = asOwner?.fromVoice ? asOwner.callState : undefined;
  if (CONFIG.features.fastRouter && !channelPolicy.fastChatDisabled) {
    // A voice MESSAGE is just its transcript (text answer + on-demand 🔊), like typed text. Owner 2026-11-10 (live
    // test, then the 20:50 steer): live voice-call turns are real-time too: the voice front answers at once in the
    // call, or says what the agent now does while today's path works in the background (no "One moment" + hold).
    // Restored call turns stay on today's path (review: restored = automatic).
    const automatic = Boolean(asOwner && (asOwner.fromVoice ? asOwner.restored && asOwner.live !== true : !asOwner.live || asOwner.restored));
    const plain = !automatic && !attachments.length && !replyRef && Boolean(text.trim());
    // A held (unfinished) prompt here: a plain message is its next part; anything else ends the hold first, so the
    // held text is enqueued before it (review m5/m6). A joined call utterance says nothing (the held one answers);
    // a call utterance never joins a held TYPED prompt (that turn speaks nothing in the call: review).
    if (plain && (!call || callHolds.has(key)) && settle.absorb(key, text, msg)) {
      if (call) call.handled = true; // the held utterance answers; this part says nothing
      return void log(`fast: joined a held prompt key=${key}`);
    }
    settle.flush(key);
    fastGate = fastGates.enter(key, fastSettings.lightTimeoutMs + fastSettings.settleMaxMs + 30_000);
    gate.release = fastGate.release;
    try {
      await fastGate.ready;
      const st = sessionCmds.runSettings(sessKey, Boolean(isolatedTag(model)));
      const fast = await fastTurn({
        msg, target, key, text, attachments: attachments.length, ...(call ? { call } : {}), automatic, chosenModel: model !== undefined,
        pinned: st.extraArgs.length > 0 || st.plan || Boolean(st.resumeFile) || Boolean(st.preamble), replied: Boolean(replyRef), newThread: r?.kind === "new-thread" && msg.channel.type !== ChannelType.GuildVoice,
        fastChatDisabled: channelPolicy.fastChatDisabled,
      });
      if (fast === "done") return void fastGate.release();
      if (fast !== "heavy") {
        text = fast.text;
        ownerWords = fast.text;
        if (fast.joined.length > 0) {
          const merged = ownerPrompts.mergeJoined(msg.id, fast.joined.map((m) => m.id), fast.text);
          if (merged.merged && merged.needsSummary) void summarizeOwnerPrompt(merged.id, merged.text);
        }
        for (const m of fast.joined) void statusReact.set(m, "➕");
      }
      // Today's path runs and nothing was said for this call turn (router skipped or failed, a joined prompt):
      // today's start, "One moment." + hold music until the answer is spoken.
      if (call && callNeedsStart(fast, call.handled)) call.fallback();
    } catch (e) {
      log(`fast: ${(e as Error).message}`); // today's path still runs
      if (call && !call.handled) call.fallback();
    }
    // Review m7: the light chat before this message, taken now (not when the queued run starts).
    lightNote = lightLog.take(key);
  } else if (call) {
    earlyFronts.get(call)?.abort.abort();
    if (!call.handled) call.fallback();
  }
  const skipAutoRotate = Boolean(asOwner?.restored) || isContinuationText(text);
  const run = mirrored && !stack
    ? () => runMirrored(mirrored.channelId, threadId, target, { source, content: `${lightNote}${quote}${text}`, threadUrl, messageUrl: routed?.sourceUrl ?? msg.url, where, attachments }, false, fmRun, model, (askedEffort = isolatedTag(model) ? null : (useAdvisorTurn ? advisorEffort : promptEffort(text))), skipAutoRotate, pinnedThinking, useAdvisorTurn ? ["--advisor"] : [], useAdvisorTurn ? "answer-shadow-advisor" : undefined, useAdvisorTurn ? "advisor re-ask" : undefined)
    : async () => {
        const waitStarted = Date.now();
        if (!(await waitSessionFreeOrCancel(sessKey, target.id))) {
          return { ok: false, timedOut: false, idle: false, cancelled: true, code: null, stdout: "", stderrTail: "", durationMs: Date.now() - waitStarted, startedAt: waitStarted };
        }
        // /resume pin, /new and /mode settings of this session (src/sessioncmds.ts).
        // Shadow re-ask/nudge turns never steal or consume a pending /new or /resume pin.
        const st = sessionCmds.runSettings(sessKey, Boolean(isolatedTag(model)), { forceAdvisor: useAdvisorTurn, ignorePin: Boolean(asOwner?.shadowNudge) });
        planRun = st.plan;
        try {
          const rotation = planSessionRotation({
            key: sessKey,
            sessionDir: sessionDir(sessKey),
            maxTokens: autoRotateThreshold(),
            explicitFresh: st.fresh,
            resumeFile: st.resumeFile,
            skipAutoRotate,
            stackName: stack?.name,
            stackMemoryPath: stack ? stackMemoryFile(stack.name) : undefined,
          });
          if (rotation.rotate) log(`session-rotate: ${sessKey} reached ${rotation.prevUsed} tokens (limit ${rotation.maxTokens}); starting fresh`);
          const effectiveFresh = st.fresh || rotation.rotate;
          const followUpNow = !effectiveFresh && hasSession(sessKey);
          const prompt = buildPrompt({ source, content: `${rotation.rotate ? rotation.notice : ""}${st.preamble}${stackHeader}${lightNote}${quote}${text}`, threadUrl, messageUrl: routed?.sourceUrl ?? msg.url, where, followUp: followUpNow, attachments, approvals: approvals.takeResults(sessKey) });
          // Card discord-prompt-effort-keyword: "use max level thinking" in the prompt runs this turn at that effort
          // (replaces a /mode effort for this turn only; isolated Venice/Qwen turns keep their own flags).
          askedEffort = isolatedTag(model) ? null : (useAdvisorTurn ? advisorEffort : promptEffort(text));
          const effortArgs = effortArgsFor(sessKey, st.extraArgs, askedEffort, Boolean(isolatedTag(model)), pinnedThinking, useAdvisorTurn ? "advisor re-ask" : undefined);
          const res = await runOmpTracked(
            sessKey,
            cwd,
            prompt,
            { channelId: target.id, runId: fmRun, model, extraArgs: [...effortArgs, ...models.stackArgs(stack?.name)], resumeFile: st.resumeFile, fresh: effectiveFresh },
            { modelSource: useAdvisorTurn ? "answer-shadow-advisor" : override ? "override" : stack ? `stack:${stack.name}` : "default", requestedThinking: extractThinkingFlag(effortArgs) ?? null },
          );
          if (rotation.rotate && !res.cancelled && res.sessionFile && res.sessionFile !== rotation.prevFile) {
            recordSessionRotation(STATE_DIR, { key: sessKey, prevUsed: rotation.prevUsed, maxTokens: rotation.maxTokens, prevModel: rotation.prevModel });
          }
          return res;
        } finally {
          if (!asOwner?.shadowNudge) sessionCmds.afterRun(sessKey);
        }
      };

  // A job restored after a restart may still carry our ⏳ or ⚙️ from the old process: set() then replaces it.
  const carried = [jobReaction("queued", WORKING)!, jobReaction("running", WORKING)!].filter((e) => {
    const name = (e.match(/^<a?:(\w+):\d+>$/)?.[1] ?? e).replace(/\uFE0F/g, "");
    return msg.reactions.cache.some((r) => r.me && r.emoji.name?.replace(/\uFE0F/g, "") === name);
  });
  if (carried[0]) statusReact.assume(msg, carried[0]);
  for (const e of carried.slice(1)) void setReaction(msg, e, false); // one status slot per message: remove a second one
  void statusReact.set(msg, jobReaction("queued", WORKING));
  // Owner 2026-10-18: mark the cards this response answers as 📨 Queued before the run starts (no double submits).
  // Refs: the menu / replied-to message ids, plus links and `⚓ item:` tokens in the OWNER's text only. The replied-to
  // bot message is not scanned: its "Still waiting" links and item tokens name cards the owner did not answer.
  // A job restored after a restart was marked when it first arrived. markQueued never throws.
  // Ask answers (menuIds) carry bot-written question text, so only the owner's own words are scanned.
  if (!asOwner?.restored && !asOwner?.noMarkQueued) {
    const movedCards = await markQueued(responseRefs(asOwner ? [msg.id, ...(asOwner.menuIds ?? [])] : [msg.id, replyRef], asOwner?.menuIds ? [] : [text]), { log, expand: true });
    if (movedCards.length) trackCardLifecycle(movedCards, "answer");
  }
  const preview = jobPreview(text);
  let startedAt: number | undefined;
  const bypassPause = bypassesPause(asOwner);
  const tagged = stack ?? (mirrored?.channelId === FIRSTMATE_CHANNEL_ID && !threadId ? stackRouter.stack(GENERAL) : stackRouter.stackByChannel(msg.channelId, parentId));
  // Card job-channel-auto-steer: in non-FIRSTMATE job channels, an owner follow-up interrupts the active
  // bot turn on the same channel so it steers and resumes immediately instead of sitting queued behind it.
  if (!asOwner?.auto && !asOwner?.restored && !stack && mirrored && mirrored.channelId !== FIRSTMATE_CHANNEL_ID && parentId !== FIRSTMATE_CHANNEL_ID && queue.status().running.some((j) => jobKeys.get(j.id) === target.id)) {
    if (stopRun(target.id)) log(`auto-steer: interrupted active bot run in ${target.id} for owner follow-up`);
  }
  const { id, position } = queue.enqueue({
    key,
    label,
    channelId: target.id,
    preview,
    run,
    ...(stack ? { group: "stack" } : {}),
    // Card pause-resume-emergency: a live owner message runs during the maintenance pause; restored jobs, automatic
    // continues, retries and automatic turns still wait for ▶️ Resume.
    ...(bypassPause ? { bypassPause: true } : {}),
    // Populate jobKeys, savedJobs, and jobStacks synchronously BEFORE queue.onChange fires.
    onRegistered: (regId, regPos) => {
      jobKeys.set(regId, target.id);
      if (asOwner?.replaces) savedJobs.restored(asOwner.replaces);
      if (!asOwner?.shadowNudge) {
        savedJobs.add({ id: regId, channelId: msg.channelId, messageId: msg.id, authorId, text, fromVoice: asOwner?.fromVoice, attachments, enqueuedAt: Date.now(), restarts: asOwner?.restarts });
      }
      fmCleaner?.setJob(msg.id, regId);
      // Card mq-routed-list-gaps: a Routed row only for the owner's own new words (no automatic, restored, retried or
      // continued turn; a voice transcript counts as the owner's). `live` restores are new owner messages (runNormally).
      if (!threadId) fmTrackLocal(msg, regId, { owner: authorId === OWNER_ID && !asOwner?.auto && !(asOwner?.restored && !asOwner?.live) && speakerId(msg.id, msg.author.id, relayAuthors) === OWNER_ID, reply: Boolean(replyRef ?? msg.reference?.messageId), text: ownerWords, menu: closedMenuPick || Boolean(asOwner?.menuIds?.length) });
      jobOwnerLinks.set(regId, msg.url);
      if (transientThread) transientThreads.set(regId, transientThread);
      if (!tagged) {
        const fb = stackRouter.stackForJob(msg.channelId, parentId, mirrored?.name ?? (msg.channel as { name?: string }).name ?? "", text);
        if (fb) jobStacksFallback.set(regId, fb.name);
      }
      if (tagged) jobStacks.set(regId, tagged.name);
      if (stack) stackRouter.track(regId, stack, preview, msg.url, msg.id, regPos === 0);
      jobLinks.set(regId, msg.url);
    },
    onStart: () => {
      queuedMsgs.delete(id);
      // Owner 2026-10-15: ⏳ = waiting in the queue, ⚙️ = being worked on now.
      void statusReact.set(msg, jobReaction("running", WORKING));
      // Owner 2026-10-15: turn this job's ⏳ Queued. note into Working… in place, so the order stays
      // ✅ done → ⚙️ Working (Stop) → ⏳ waiting (Cancel). No note (started at once): post at the bottom.
      const note = queuedNotes.get(id);
      queuedNotes.delete(id);
      startedAt = Date.now();
      log(`job start key=${key} cwd=${cwd || "(mirror)"} followUp=${followUp}`);
      // One board edit per job start (owner 2026-10-15): the refresh after Working… posts below covers it.
      const stop = new ButtonBuilder().setCustomId(`${STOP_PREFIX}${id}`).setLabel("Stop").setEmoji("❌").setStyle(ButtonStyle.Danger);
      const working = { content: `${WORKING} Working…\n${formatMachineLine(HOST_LABEL)}`, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(stop, checkButton(target.id))], ...QUIET };
      const post = () => msg.reply(working);
      void showWorking(note, { content: working.content, components: working.components, ...NO_PINGS }, post)
        .then((m) => {
          const lateOutcome = finishedJobs.get(id);
          if (lateOutcome !== undefined) {
            finishedJobs.delete(id);
            return void finalizeStatusChrome(m, {
              channelId: target.id,
              firstmateChannelId: FIRSTMATE_CHANNEL_ID,
              outcome: lateOutcome,
              kind: "working",
              jobId: id,
              hub: turboHub,
            });
          }
          workingMsgs.set(id, own(m));
          // Card sma-bot-lost-turns: a restart deletes this Working… message (its Stop button is for the old job id).
          const rec = savedJobs.get(id);
          if (rec && rec.noteId !== m.id) {
            rec.noteId = m.id;
            saveQueue();
          }
          jobLinks.set(id, m.url); // board "Now" links to the Working… message with Stop
          void editBoard(target.id, ""); // refresh now so the Now link points at Working… at once
          let editing = false;
          // Owner 2026-10-15: first heartbeat after ~2 s (the run is registered by then), then every 10 s.
          // One edit per 10 s stays far below Discord's edit rate limit (5 per 5 s per channel).
          const tick = () => {
            const hb = runHeartbeat(target.id);
            if (!hb || editing || !workingMsgs.has(id)) return;
            editing = true;
            let content: string;
            try {
              content = hb.tick();
              // UX item 5: a run quiet for ~10 min (before the idle stop) gets ONE check report by itself.
              const v = hb.lastView;
              if (v?.tree.alive && !autoChecked.has(id) && Date.now() - lastActivity(v) >= autoCheckQuietMs(IDLE_TIMEOUT_MS)) {
                autoChecked.add(id);
                void postCheck(target.id, "quiet", m, id).catch((e) => log(`check quiet ${id}: ${(e as Error).message}`));
              }
            } catch (e) {
              editing = false;
              return void log(`heartbeat ${id}: ${(e as Error).message}`);
            }
            m.edit({ content, ...NO_PINGS })
              .catch((e) => {
                log(`heartbeat edit ${id}: ${(e as Error).message}`);
                if (e instanceof DiscordAPIError && e.code === 10008) clearInterval(heartbeatTimers.get(id)); // message deleted
              })
              .finally(() => (editing = false));
          };
          heartbeatTimers.set(id, setInterval(tick, HEARTBEAT_MS));
          setTimeout(tick, 2_000);
        })
        .catch(() => { finishedJobs.delete(id); void editBoard(target.id, ""); }); // Working… failed: still refresh the board
    },
    onDone: async (res, err, state) => {
      if (shuttingDown) return void log(`job ${id} ended during shutdown (${state}); it runs again after the start`);
      let answer: Message | undefined;
      noteApiFallback(res, where);
      try {
      // Owner 2026-10-15: finalize Working… / Check chrome safely (in-place edit in FIRSTMATE, delete elsewhere).
      clearInterval(heartbeatTimers.get(id));
      heartbeatTimers.delete(id);
      const chromeOutcome: ChromeOutcome =
        state === "stopped"
          ? "stopped"
          : res?.idle
            ? "idle_timed_out"
            : res?.timedOut
              ? "timed_out"
              : res?.ok
                ? "done"
                : "failed";
      // 🩺 Check reports only matter while the job runs: a good finish removes them; a failure keeps them as evidence.
      const checks = checkMsgs.get(id) ?? [];
      checkMsgs.delete(id);
      autoChecked.delete(id);
      if (res?.ok && checks.length) {
        void finalizeStatusChromeBatch(checks, {
          channelId: target.id,
          firstmateChannelId: FIRSTMATE_CHANNEL_ID,
          outcome: "done",
          kind: "check",
          jobId: id,
          hub: turboHub,
        });
      }
      const wm = workingMsgs.get(id);
      if (wm) {
        void finalizeStatusChrome(wm, {
          channelId: target.id,
          firstmateChannelId: FIRSTMATE_CHANNEL_ID,
          outcome: chromeOutcome,
          kind: "working",
          jobId: id,
          hub: turboHub,
        });
      } else finishedJobs.set(id, chromeOutcome); // reply not posted yet: finalize it when it lands
      workingMsgs.delete(id);
      jobKeys.delete(id);
      jobLinks.delete(id);
      if (state === "stopped") {
        autoContinues.delete(target.id);
        if (asOwner?.fromVoice) void voicechat.stopHold();
        void statusReact.set(msg, jobReaction(state, WORKING));
        const undoEntry: { msg: Message; startedAt: number; text: string; stopMsg?: Message } = { msg, startedAt: startedAt ?? Date.now(), text };
        undoJobs.set(String(id), undoEntry);
        const row = stoppedRow(id);
        answer = (await msg.reply({ content: "🛑 Stopped. To steer, just type or dictate a correction. To go on, tap ▶️ Resume. To go back to before this message, tap 🔙 Undo. To clear this out, tap 🗑️ Remove.", components: [row], ...QUIET }).catch(() => null)) ?? undefined;
        if (answer) {
          if (undoJobs.get(String(id)) === undoEntry) undoEntry.stopMsg = answer;
          else void answer.edit({ components: [] }).catch(() => {});
        }
        void editBoard(target.id, `\n🛑 **Stopped:** ${maskedLabelText(preview)}`);
        return;
      }
      void editBoard(target.id, `\n${state === "done" ? "✅" : "❌"} **Done:** ${maskedLabelText(preview)}`);
      if (!res?.timedOut) autoContinues.delete(target.id); // the chain ends with any normal finish
      log(`job ${id} done key=${key} ok=${res?.ok ?? false} code=${res?.code ?? "n/a"} timedOut=${res?.timedOut ?? false} ms=${res?.durationMs ?? 0}`);
      void statusReact.set(msg, jobReaction(state, WORKING));
      if (res?.ok) {
        // Card bridge-answer-latest-only: post the answer to the owner's message, not a later advisory-only follow-up.
        let spokenText = res.stdout;
        if (res.sessionFile && res.startedAt) {
          const fixed = await ownerFirstAnswer(res.sessionFile, res.startedAt, res.stdout).catch(() => null);
          if (fixed) {
            log(`job ${id}: final answer was an advisory follow-up; posting the owner answer first`);
            res.stdout = fixed.text;
            spokenText = fixed.spoken;
          }
        }
        // Owner 2026-10-31: speech is made on demand (🔊 button) to keep the GPU free; voice-call answers are still spoken at once.
        const spokenSource = prepareOutbound(extractAsk(spokenText).text).messages.filter((m) => !m.paste).map((m) => m.content).join("\n");
        const voice = asOwner?.fromVoice === true;
        const audio = voice ? synthesize(spokenSource).catch(() => null) : Promise.resolve(null);
        const ready = voice ? await Promise.race([audio, new Promise<"late">((r) => setTimeout(() => r("late"), 45_000))]) : null;
        const turnThinking = askedEffort ? (useAdvisorTurn ? `${askedEffort} (advisor re-ask)` : `${askedEffort} (asked in prompt)`) : (res.thinking ?? lastThinking(res.sessionFile));
        const shadowSink: SendSink = { messages: [], asks: [] };
        answer = await sendText(target, res.stdout, undefined, msg, voice, typeof ready === "string" && ready !== "late" ? ready : undefined, audioName(text), [], startedAt, fmRun, undefined, modelWithThinking(withCtx(res.model ?? models.defaultModel(), res.sessionFile), turnThinking), false, shadowSink);
        // Card answer-shadow-jev: non-blocking JEV relevance check on the final answer (never hooks sendText directly).
        const shadowTarget = shadowSink.lastText;
        if (shadowTarget) {
          const channelName = mirrored?.name ?? (target && "name" in target && typeof target.name === "string" ? target.name : undefined);
          const cleanAnswer = extractAsk(res.stdout).text;
          void runAnswerShadow({
            config: CONFIG.answerShadow,
            runKey: `${key}:${msg.id}`,
            channelId: target.id,
            askText: ownerWords,
            answerText: cleanAnswer,
            answerContent: shadowTarget.content,
            skip: {
              isVoice: voice || hadVoiceAttachment,
              isMenuPick: closedMenuPick || Boolean(asOwner?.menuIds?.length),
              isAutoTurn: Boolean(asOwner?.auto),
              isNudgeTurn: Boolean(asOwner?.shadowNudge),
              channelId: origChannelId,
              parentId,
              channelName,
              authDropsChannelId: AUTH_DROPS_CHANNEL_ID,
              voiceChannelIds: [VOICE_CHANNEL_ID, VOICE_TRANSCRIPT_CHANNEL_ID],
              alertChannels: ALERT_CHANNELS,
            },
            judge: shadowJudge,
            nudgeCap: shadowNudgeCap,
            editAnswer: async (next) => {
              await shadowTarget.edit({ content: next, allowedMentions: { parse: [] } });
            },
            advisorReask: async (prompt) => {
              let paneStored: string | undefined;
              if (mirrored && !stack) {
                const d = await mirror.decide(mirrored.channelId, threadId, FIRSTMATE_CHANNEL_ID).catch(() => null);
                if (!d || d.entry.archived) return "ended";
                // Live job pane owns this folder/session; fall back to queuing the shadow prompt into jobQueue.
                if (d.mode === "busy") return "fallback";
                if (d.mode === "pane") paneStored = storedModel(d.sessionFile);
              }
              const observedStored = paneStored ?? res.observedModel ?? res.model ?? (res.sessionFile ? storedModel(res.sessionFile) : undefined);
              const advTarget = resolveAdvisorReaskTarget({ channelModel: baseModel, storedModel: observedStored });
              if (!advTarget.eligible) {
                log(`answer-shadow ${target.id}: advisor re-ask fell back to nudge (${advTarget.reason})`);
                return "fallback";
              }
              try {
                log(`answer-shadow ${target.id}: triggering advisor re-ask turn (model=${advTarget.model ?? "session-default"}${advTarget.thinking ? `:${advTarget.thinking}` : ""})`);
                const dispatch: { outcome: "enqueued" | "busy-pane" | "ignored" } = { outcome: "ignored" };
                await handle(shadowTarget, { authorId, text: prompt, attachments: [], restored: true, auto: true, shadowNudge: true, advisorReask: true, dispatch });
                if (dispatch.outcome === "enqueued") return "sent";
                if (dispatch.outcome === "busy-pane") return "fallback";
                return "skipped";
              } catch (e) {
                log(`answer-shadow advisor re-ask ${target.id}: ${(e as Error).message}`);
                return "skipped";
              }
            },
            nudge: async (prompt, shadowRes) => {
              if (mirrored && !stack) {
                const d = await mirror.decide(mirrored.channelId, threadId, FIRSTMATE_CHANNEL_ID).catch(() => null);
                if (!d || d.entry.archived) return "ended";
                if (d.mode === "busy") {
                  const qOk = jobQueue.add(d.entry.paneId, {
                    messageId: shadowTarget.id,
                    channelId: mirrored.channelId,
                    noteId: null,
                    url: shadowTarget.url,
                    text: prompt,
                    bot: true,
                    kind: "shadow",
                    shadowLine: formatShadowCardNote(shadowRes, "needs check"),
                  });
                  if (qOk) {
                    void jobQueue.tick();
                    return "sent";
                  }
                  return "skipped";
                }
              }
              try {
                // Use shadowTarget (already inside `target`) so `new-thread` channels never re-call msg.startThread().
                const dispatch: { outcome: "enqueued" | "busy-pane" | "ignored" } = { outcome: "ignored" };
                await handle(shadowTarget, { authorId, text: prompt, attachments: [], restored: true, auto: true, shadowNudge: true, dispatch });
                return dispatch.outcome === "enqueued" ? "sent" : "skipped";
              } catch (e) {
                log(`answer-shadow nudge ${target.id}: ${(e as Error).message}`);
                return "skipped";
              }
            },
            recordCard: mirrored && !stack
              ? async (r, outcome, markNeedsCheck) => {
                  await recordShadowCard({
                    paneId: mirrored.paneId,
                    tab: mirrored.tab,
                    note: formatShadowCardNote(r, outcome),
                    markNeedsCheck,
                    log,
                  });
                }
              : undefined,
            log,
          });
        }
        // Card sma-bot-lost-turns: the answer has posted; a restart while the voice audio still plays must not run it again.
        if (savedJobs.settle(id)) saveQueue();
        if (planRun && isPlanAnswer(res.stdout)) await target.send({ content: "📝 Plan ready.", components: [sessionCmds.planRow()], ...QUIET }).catch(() => {});
        answer = (await postEarlierExtras(target, res, msg).catch((e) => void log(`earlier extras: ${(e as Error).message}`))) ?? answer;
        const file = await audio;
        if (!file && voice) void voicechat.stopHold();
        if (file) {
          if (ready === "late") {
            log("tts late: posting audio separately");
            const ref = { reply: { messageReference: msg.id, failIfNotExists: false } };
            await target.send({ content: "🔊", files: [new AttachmentBuilder(file, { name: audioName(text) })], ...ref, ...QUIET }).catch((e) => log(`tts post: ${(e as Error).message}`));
          }
          // Phone-call rule (owner 2026-10-13): only answers to what was SAID in the call are spoken.
          const said = await voicechat.speakFile(file).catch((e) => (log(`voice say: ${(e as Error).message}`), "failed" as const));
          // Card voicecall-drop: an answer the call could not play gets a visible note under the text answer.
          if (said === "failed") await target.send({ content: "🔇 I could not say this answer in the voice call (the call dropped or you left). The answer is above as text.", reply: { messageReference: answer?.id ?? msg.id, failIfNotExists: false }, ...QUIET }).catch(() => {});
          if (said === "missed") await target.send({ content: "🔇 You left the call before this answer was ready. The answer is above as text; I will say it when you rejoin the call within 15 minutes.", reply: { messageReference: answer?.id ?? msg.id, failIfNotExists: false }, ...QUIET }).catch(() => {});
          void transcriptLog(`🤖 **OMP:** ${speakable(spokenSource)}`);
          rmSync(dirname(file), { recursive: true, force: true });
        }
        return;
      }
      if (asOwner?.fromVoice) void voicechat.stopHold();
      if (res?.timedOut && !res.cancelled && timeLimitContinue(msg.channelId, parentId, CONFIG.timeLimitContinueChannelIds, CONFIG.unrestrictedChannelIds)) {
        // Owner 2026-10-19 (Qwen + FXplex – dev): continue the same session after the time limit; ❌ Stop ends the loop.
        const n = (autoContinues.get(target.id) ?? 0) + 1;
        autoContinues.set(target.id, n);
        log(`time-limit auto-continue ${target.id} #${n}`);
        answer = await sendText(target, `⏱️ The run hit the ${limitText(res)}. 🔁 Continuing automatically (#${n}). Tap ❌ Stop on the next Working… message to end it.`, undefined, undefined, false, undefined, undefined, [], startedAt, fmRun);
        void handle(msg, { authorId, text: "continue", attachments: [], restored: true }).catch((e) => log(`auto-continue ${target.id}: ${(e as Error).message}`));
        return;
      }
      if (res?.timedOut) {
        answer = await sendText(
          target,
          `⏱️ The run hit the ${limitText(res)} and was stopped. The session is kept — reply here to continue.${res.stdout ? `\n\nPartial output:\n${res.stdout}` : ""}`,
          undefined, undefined, false, undefined, undefined, [], startedAt, fmRun,
        );
        return;
      }
      // Owner 2026-10-21: a provider refusal (cyber, reasoning_extraction, …) in the FIRSTMATE channel resets FIRSTMATE automatically (src/cyberreset.ts).
      if (FIRSTMATE_CHANNEL_ID && key === `mirror-${FIRSTMATE_CHANNEL_ID}` && res && !res.cancelled) {
        const sideDir = join(SESSIONS_DIR, FIRSTMATE_SESSION.key);
        const files = [newestJsonl(sideDir), mirror.byChannel(FIRSTMATE_CHANNEL_ID)?.sessionFile];
        if (isProviderRefusal({ output: `${res.stderrTail}\n${res.stdout}`, sinceMs: startedAt ?? Date.now() - RUN_TIMEOUT_MS, files })) {
          log("cyber-reset: refusal detected in FIRSTMATE run");
          const r = await resetFirstmate({ sessionsDir: SESSIONS_DIR, sideKey: FIRSTMATE_SESSION.key, pane: FIRSTMATE_PANE, stateFile: join(STATE_DIR, "cyber-reset.json"), log }).catch((e) => ({ ok: false, pane: "failed" as const, reason: (e as Error).message }));
          log(`cyber-reset: ok=${r.ok} pane=${r.pane}${r.reason ? ` (${r.reason})` : ""}`);
          answer = await sendText(target, resetNotice(r), undefined, undefined, false, undefined, undefined, [], startedAt, fmRun);
          return;
        }
      }
      // Owner pick 2026-10-23 (UX item 7): plain cause line + 🔁 Retry on the same message; automatic retries
      // (two tries) for transient and unknown failures (src/failcause.ts, card heal-failed-finished).
      const errOut = `${err ? (err as Error).message : ""}\n${res?.stderrTail ?? ""}`;
      let cause = classifyFailure(errOut, res?.code);
      if (cause.kind === "unknown" && res?.stdout) {
        if (/Refusal \(/.test(res.stdout)) cause = classifyFailure("Refusal (", res.code); // answer text may quote codes; only a refusal counts
        else if (/Antigravity CLI conversation replay is \d+ bytes, above the \d+-byte limit/i.test(res.stdout)) {
          cause = classifyFailure(res.stdout, res.code);
        }
      }
      const detail = err ? (err as Error).message : (res?.stderrTail || res?.stdout || "no output").slice(-800);
      const autoMs = autoRetryDelay(cause, res?.durationMs ?? 0, autoRetried.count(msg.id), res?.toolCalls);
      const attempt = autoRetried.count(msg.id) + 1;
      log(`job ${id} failure cause=${cause.kind} transient=${cause.transient} autoRetryMs=${autoMs ?? 0} attempt=${attempt}`);
      // A run that already used tools resumes (unknown count: the original text, so the message is never lost) with "continue" so finished steps are not run again.
      const retryText = autoMs && (res?.toolCalls ?? 0) > 0
        ? `Continue from where you stopped. The last run failed (${cause.kind === "rate-limit" ? "a provider rate limit" : cause.kind}). Do not repeat steps that already finished (commits, posts, card edits, messages).`
        : text;
      retryJobs.set(String(id), { msg, text: retryText, attachments });
      // sendText keeps the reply's dashboard link; the 🔁 Force retry (+ ⏳ Cooling down) row is added to that message.
      const coolingUntil = autoMs ? new Date(Date.now() + autoMs) : undefined;
      // Card firstmate-channel-declutter: a rate-limited FIRSTMATE run reports in 🚦-rate-limits (with a link to the message).
      const fText = failureText(cause, redact(detail).text, autoMs, attempt);
      const rlId = target.id === FIRSTMATE_CHANNEL_ID ? routeFirstmateSide(target.id, fText) : target.id;
      const rlChannel = rlId !== target.id ? await privateChannel(rlId) : null;
      answer = await sendText(rlChannel ?? target, rlChannel ? `${fText}\n-# Message: ${msg.url}` : fText, undefined, undefined, false, undefined, undefined, [], startedAt, fmRun);
      if (answer) await answer.edit({ components: [SessionCommands.retryRow(id, coolingUntil)] }).catch((e) => log(`retry button ${id}: ${(e as Error).message}`));
      else await target.send({ content: "🔁 Run it again?", components: [SessionCommands.retryRow(id, coolingUntil)], ...QUIET }).catch(() => {});
      if (autoMs) {
        autoRetried.add(msg.id);
        autoRetryIds.add(id); // owner 2026-11-09: a run that retries by itself is not a failed job on the board
        const failMsg = answer;
        setTimeout(() => {
          const job = retryJobs.get(String(id));
          if (!job) return; // the owner tapped 🔁 Force retry first
          retryJobs.delete(String(id));
          void failMsg?.edit({ content: failMsg.content.replace(/⏳ Cooling down: retrying by itself in [^.]*\. Tap 🔁 Force retry to run it now\./, `🔁 Retried automatically after the cool-down (attempt ${attempt}, see below).`), components: [] }).catch(() => {});
          void handle(job.msg, { authorId: OWNER_ID, text: job.text, attachments: job.attachments, restored: true }).catch((e) => log(`auto-retry ${id}: ${(e as Error).message}`));
        }, autoMs);
      }
      } finally {
        // Card sma-bot-lost-turns: the reply has posted, so a restart from now on never runs this turn again.
        if (savedJobs.settle(id)) saveQueue();
        // Owner 2026-10-15: when the queue is done, the board moves below the last answer.
        void boardToBottom(target.id);
      }
    },
  });
  if (asOwner?.dispatch) asOwner.dispatch.outcome = "enqueued";
  fastGate?.release(); // card jev-fast-router: the next message of this place may go now (order kept)
  setTimeout(() => {
    const st = queue.status();
    const started = st.running.some((r) => r.id === id);
    const waiting = st.queued.some((q) => q.id === id);
    const behindOwn = st.running.some((r) => jobKeys.get(r.id) === target.id && r.id !== id);
    const noWorking = started && !workingMsgs.has(id) && !finishedJobs.has(id);
    if (!noWorking && !(waiting && !behindOwn)) return;
    if (Date.now() - (noStartChecked.get(target.id) ?? 0) < 5 * 60_000) return; // one per channel per 5 min
    noStartChecked.set(target.id, Date.now());
    void postCheck(target.id, "no-start", msg).catch((e) => log(`check no-start ${id}: ${(e as Error).message}`));
  }, 60_000);
  if (position > 0) {
    queuedMsgs.set(id, { msg });
    void syncBadges();
    // Owner 2026-10-15: each queued message gets a silent "⏳ Queued." note with its own Cancel button.
    const note = await msg.reply({ content: "⏳ Queued.", components: [cancelRow(id)], ...QUIET }).catch(() => null);
    // Race: the job can start (or be cancelled) while this reply is in flight. Then onStart found no note and
    // posted Working… at the bottom; a late note must not keep a Cancel button for a running job.
    if (note && noteIsLate(id, queue.status().queued.map((q) => q.id))) {
      void finalizeStatusChrome(note, {
        channelId: target.id,
        firstmateChannelId: FIRSTMATE_CHANNEL_ID,
        outcome: "replaced",
        kind: "queued",
        jobId: id,
        hub: turboHub,
      });
    } else if (note) {
      queuedNotes.set(id, note);
      jobLinks.set(id, note.url); // owner 2026-10-15: board links go to the note with Cancel
      const saved = savedJobs.get(id);
      if (saved) {
        saved.noteId = note.id;
        saveQueue();
      }
    }
    const place = queue.status().queued.findIndex((q) => q.id === id) + 1 || position;
    if (queueBoards.has(target.id)) await editBoard(target.id, `\n➕ **Queued:** ${maskedLabelText(preview)} (#${place} in line)`);
    else if (queueBoxAllowed(target.id, FIRSTMATE_CHANNEL_ID)) {
      const rendered = renderBoardWithComponents(target.id, []);
      const sent = await target.send({ content: rendered.text, components: rendered.rows, ...QUIET }).catch(() => null);
      if (sent) {
        queueBoards.set(target.id, { msg: sent, text: rendered.text, recent: [] });
        if (isStackThreadChannel(target.id)) {
          stackBoardMsg.set(target.id, sent);
          stackBoardLastSig.set(target.id, rendered.agelessSig);
          stackBoardLastWriteAt.set(target.id, Date.now());
        }
      }
    }
    if (queueBoxAllowed(target.id, FIRSTMATE_CHANNEL_ID)) keepBoardLast(target.id);
  }
}

/**
 * Plan P12: start one triage run for an incident from harness-watch, in a new thread under #omp-alerts.
 * Dedupe (one run per key per 6 h) and one run at a time: src/triage.ts.
 */
async function startTriage(i: Incident): Promise<{ started: boolean; reason?: string }> {
  if (!client.isReady()) return { started: false, reason: "gateway not ready" };
  const ok = triage.admit(i.key);
  if (!ok.start) return { started: false, reason: ok.reason };
  try {
    const alerts = await privateChannel(resolveChannel("omp-alerts") ?? "");
    if (!alerts || alerts.type !== ChannelType.GuildText) throw new Error("#omp-alerts is not available");
    const head = prepareOutbound(`🚨 **Incident triage:** \`${i.key}\`\n${oneLine(i.detail, 300)}\nAn agent investigates read-only and proposes a fix in this thread. Changes wait for your Approve button.`).messages[0]?.content.slice(0, 2000);
    const start = await alerts.send({ content: head ?? `🚨 Incident triage: ${i.key}`, ...QUIET });
    const thread = await start.startThread({ name: threadName(`triage ${i.key}`), autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek });
    triage.addThread(thread.id);
    const threadUrl = `https://discord.com/channels/${GUILD_ID}/${thread.id}`;
    const { id } = queue.enqueue({
      key: thread.id,
      label: `#omp-alerts triage ${i.key}`,
      channelId: thread.id,
      preview: `triage ${i.key}`,
      onRegistered: (regId) => {
        jobKeys.set(regId, thread.id);
      },
      onCancel: () => {
        triage.release(i.key);
        jobKeys.delete(id);
        log(`triage ${i.key}: cancelled before start; released triage.active`);
      },
      // The prompt is built when the queued run starts, so the voice rule reflects the state at that moment.
      run: () =>
        runOmpTracked(
          thread.id,
          TRIAGE_CWD,
          buildPrompt({
            source: { kind: "bridge", reason: `incident triage for harness-watch key ${i.key}; owner decision 2026-10-16 lets agents start agents to investigate new problems` },
            content: triagePrompt(i),
            threadUrl,
            where: "#omp-alerts",
            followUp: false,
          }),
          { channelId: thread.id },
          { modelSource: "triage" },
        ),
      onDone: async (res, err) => {
        triage.finish(i.key);
        noteApiFallback(res, "#omp-alerts triage");
        jobKeys.delete(id);
        log(`triage ${i.key} done ok=${res?.ok ?? false} code=${res?.code ?? "n/a"}`);
        if (err) return void (await sendText(thread, `❌ Triage run failed: ${redact((err as Error).message).text.slice(0, 300)}`));
        if (res?.cancelled) return void (await sendText(thread, "🛑 Triage run stopped."));
        if (res?.ok) return void (await sendText(thread, res.stdout, undefined, undefined, false, undefined, undefined, [], undefined, undefined, undefined, modelWithThinking(withCtx(res.model ?? models.defaultModel(), res.sessionFile), res.thinking ?? lastThinking(res.sessionFile))));
        await sendText(thread, `❌ Triage run ended with exit ${res?.code ?? "n/a"}${res?.timedOut ? " (time limit)" : ""}.`);
      },
    });
    log(`triage ${i.key}: started in thread ${thread.id} (job ${id})`);
    return { started: true };
  } catch (e) {
    triage.release(i.key);
    log(`triage ${i.key}: start failed: ${(e as Error).message}`);
    return { started: false, reason: `start failed: ${(e as Error).message}` };
  }
}

/** P5: the automatic continue did not run (a live omp holds the session, or no pane session). */
class NotContinued extends Error {}

/**
 * Plan P5 (src/stall.ts): stall lines, "resumed" lines and automatic continues for mirrored panes.
 * v2, owner decision 2026-10-16 (stopped agents may continue on their own): a turn that stopped on a transient
 * provider error is continued through the same safe resume path as a Discord message in the channel
 * (`omp -p --resume` of the pane's session, through the queue), only when no live omp holds the session.
 */
async function onWatch(e: MirrorEntry, a: WatchAction): Promise<void> {
  if (e.archived) return;
  const ch = await mirror.channel(e.channelId);
  if (!ch) return;
  const say = async (text: string) => {
    const content = prepareOutbound(text).messages[0]?.content.slice(0, 2000);
    if (content) await ch.send({ content, ...QUIET });
  };
  if (a.kind === "stall") {
    const what = `${a.tool}${a.intent ? ` (${a.intent})` : ""}`;
    return say(`⏳ **${e.tab}** · waiting on ${what} since <t:${Math.floor(a.since / 1000)}:t> (no session activity for ${Math.round(STALL_MS / 60_000)}+ min)`);
  }
  if (a.kind === "resumed") return say(`▶️ **${e.tab}** · resumed: the session is active again`);
  const msg = oneLine(a.message, 160);
  // Card autocontinue-fable-429: a 429 waits for the provider's retry-after; it never counts and never fails.
  // Saved in the watch state (src/stall.ts error.until), so the wait survives a bot restart; the tick continues then.
  const waited = e.watch?.error?.until !== undefined;
  const waitRateLimit = async (until: number, counted: boolean) => {
    if (!e.watch || e.archived) return;
    if (counted && a.kind === "continue") e.watch.continues?.pop();
    e.watch.error = { message: a.message, ts: Date.now(), until };
    mirror.save();
    log(`mirror: auto-continue ${e.machine}:${e.paneId} ${rateLimitLine(until)}`);
    await say(`⏸️ **${e.tab}** · ${rateLimitLine(until)} (${msg}). The automatic continue runs then.`);
  };
  const limitedAt = waited ? null : rateLimitUntil(a.message, Date.now());
  if (limitedAt !== null) return waitRateLimit(limitedAt, true);
  if (a.kind === "limit")
    return say(`⏸️ **${e.tab}** · the turn stopped on a transient error (${msg}). Not continued: ${MAX_CONTINUES} automatic continues in the last hour already.`);
  log(`mirror: auto-continue ${e.machine}:${e.paneId} attempt ${a.attempt} (${msg})`);
  await say(`🔁 **${e.tab}** · the turn stopped on a transient error (${msg}). Continuing it automatically (attempt ${a.attempt} of ${MAX_CONTINUES} per hour).`);
  await startContinue();
  async function startContinue(): Promise<void> {
  const where = `#${e.name}`;
  const { id } = queue.enqueue({
    key: `mirror-${e.channelId}`, // same key as Discord messages in this channel: never two runs at once
    label: `${where} automatic continue`,
    channelId: ch!.id,
    preview: "automatic continue",
    onRegistered: (regId) => {
      jobKeys.set(regId, ch!.id);
    },
    onCancel: () => {
      jobKeys.delete(id);
    },
    run: async () => {
      if (e.archived) throw new NotContinued("pane closed");
      const res = await runMirrored(
        e.channelId,
        null,
        ch!,
        {
          source: { kind: "bridge", reason: "automatic continue after a transient provider error; owner decision 2026-10-16 lets stopped agents continue on their own" },
          content: `Continue: the previous turn stopped on a transient error (${msg}).`,
          threadUrl: `https://discord.com/channels/${GUILD_ID}/${e.channelId}`,
          where,
        },
        true,
        undefined,
        undefined,
        null,
        false,
        channelRunOverrides(e.channelId, null, CONFIG).thinking ?? null,
      );
      // Only the provider's error text, and never for a run the owner stopped or that hit the time limit.
      const until = res.ok || res.cancelled || res.timedOut ? null : rateLimitUntil(res.stderrTail, Date.now());
      if (until !== null) throw new RateLimited(until);
      return res;
    },
    onDone: async (res, err) => {
      jobKeys.delete(id);
      if (e.archived) return;
      noteApiFallback(res, "a background run");
      if (err instanceof RateLimited) return waitRateLimit(err.until, false);
      if (err instanceof NotContinued) {
        if (!waited) e.watch?.continues?.pop(); // nothing ran: it does not count (a saved rate-limit wait pushed none)
        mirror.save();
        return say(`⏸️ **${e.tab}** · not continued: ${err.message}.`);
      }
      if (err) return say(`❌ **${e.tab}** · automatic continue failed: ${redact((err as Error).message).text.slice(0, 300)}`);
      if (res?.ok) {
        await sendText(ch!, `🔁 **${e.tab}** · automatic continue\n${res.stdout}`, undefined, undefined, false, undefined, undefined, [], undefined, undefined, undefined, modelWithThinking(withCtx(res.model ?? models.defaultModel(), res.sessionFile), res.thinking ?? lastThinking(res.sessionFile)));
        return;
      }
      await say(`❌ **${e.tab}** · automatic continue ended with exit ${res?.code ?? "n/a"}${res?.timedOut ? " (time limit)" : ""}.`);
    },
  });
  }
}

/** P1 + card sma-bot-lost-turns: queue the jobs saved before the restart again, in their old order (running ones once). */
async function restoreQueue(): Promise<void> {
  const jobs = savedJobs.toRestore();
  if (!jobs.length) return;
  log(`queue: restoring ${jobs.length} job(s) from before the restart (${jobs.filter((j) => j.running).length} were running)`);
  for (const j of jobs) {
    try {
      const ch = await client.channels.fetch(j.channelId).catch(() => null);
      const msg = ch?.isTextBased() ? await ch.messages.fetch(j.messageId).catch(() => null) : null;
      // The old "⏳ Queued." / "Working…" note has a Cancel or Stop button for the old job id: finalize safely (edit in place in FIRSTMATE, delete elsewhere).
      if (j.noteId && ch?.isTextBased()) {
        void ch.messages.fetch(j.noteId).then((n) =>
          finalizeStatusChrome(n, {
            channelId: j.channelId,
            firstmateChannelId: FIRSTMATE_CHANNEL_ID,
            outcome: "replaced",
            kind: "working",
            jobId: j.id,
            hub: turboHub,
          }),
        ).catch(() => {});
      }
      if (!msg) {
        savedJobs.restored(j);
        log(`queue: saved job ${j.id} dropped (message ${j.messageId} not found)`);
        saveQueue();
        continue;
      }
      const plan = restorePlan(j);
      if (plan.note) await msg.reply({ content: plan.note, ...QUIET }).catch(() => {});
      if (plan.action === "drop") {
        log(`queue: running job ${j.id} not run again (already re-run after a restart)`);
        savedJobs.restored(j);
        saveQueue();
        continue;
      }
      await handle(msg, { authorId: j.authorId, text: j.text, fromVoice: j.fromVoice, attachments: j.attachments ?? [], restored: true, restarts: plan.restarts, replaces: j });
      savedJobs.restored(j); // no-op when handle() queued it; else (e.g. a pinned-model route) it leaves the file
      log(`queue: saved job ${j.id} queued again${j.running ? " (was running)" : ""}`);
    } catch (e) {
      savedJobs.restored(j);
      log(`queue: saved job ${j.id} restore failed: ${(e as Error).message}`);
    }
  }
  saveQueue();
}

// discord.js waits out 429s silently; log them so stalls (for example board reprints) are visible. `major` is the
// route's channel id, so a check can tell which channel hits the limit (card master-queue-rate-limit-fix).
client.rest.on("rateLimited", (i) => log(`rate limited ${i.method} ${i.route} major=${i.majorParameter} wait=${i.timeToReset}ms global=${i.global}`));

const ASKS_FILE = join(STATE_DIR, "asks.json");
setAnswerSource(() => answeredMenuIds(ASKS_FILE));
setOpenMenuSource(() => openMenuMsgIds(ASKS_FILE)); // card ux-answer-moves-card: a card still waiting on another open menu stays
client.once(Events.ClientReady, () => setTimeout(renameStackThreads, 15_000));
// Card firstmate-channel-declutter (owner 2026-11-20): every hour remove FIRSTMATE clutter the bot posted
// (/usage, terminal replies, reminders, rate-limit notices at once; restart, secret-receipt and account-limit notices after 24 h).
const sweepFirstmate = async (): Promise<void> => {
  const ch = FIRSTMATE_CHANNEL_ID ? await privateChannel(FIRSTMATE_CHANNEL_ID) : null;
  const botId = client.user?.id;
  if (!ch || !botId || !("messages" in ch)) return;
  // Up to 5 pages back, until past 25 h (a busy channel pushes day-old notices off the first page).
  const all: Message[] = [];
  let before: string | undefined;
  for (let p = 0; p < 5; p++) {
    const got = await ch.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!got.size) break;
    all.push(...got.values());
    before = got.last()?.id;
    if ((got.last()?.createdTimestamp ?? 0) < Date.now() - 25 * 3600_000) break;
  }
  const msgs: SweepMsg[] = all.map((m) => ({ id: m.id, authorId: m.author.id, content: m.content, createdMs: m.createdTimestamp, components: m.components.length, interaction: null }));
  for (const d of pickDeletions(msgs, botId, Date.now())) {
    await ch.messages.delete(d.id).then(() => log(`firstmate sweep: deleted ${d.id} (${d.kind})`)).catch((e: Error) => log(`firstmate sweep ${d.id}: ${e.message}`));
  }
};
// Card fm-no-deletes-all (owner 2026-11-22): "No more deleting at FIRSTMATE." sweepFirstmate is no longer scheduled.
void sweepFirstmate;
// Card usage-channel (owner 2026-11-22): 📊-usage next to FIRSTMATE keeps one /usage message, edited every 60 s.
let usageChannelId = CONFIG.usageChannelId ?? "";
const usageChannel = new UsageChannel({
  render: () => usageReportMessage(OMP_BIN),
  getChannelId: () => usageChannelId,
  createChannel: async () => {
    const fm = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
    const guild = await client.guilds.fetch(GUILD_ID);
    const parent = fm && "parentId" in fm ? fm.parentId : null;
    const position = fm && "position" in fm && typeof fm.position === "number" ? fm.position + 1 : undefined;
    const ch = await guild.channels.create({ name: USAGE_CHANNEL_NAME, type: ChannelType.GuildText, parent, ...(position !== undefined ? { position } : {}), topic: "Live /usage, updated every minute by the bot." });
    return ch.id;
  },
  saveChannelId: (id) => {
    const changed = usageChannelId !== id;
    usageChannelId = id;
    CONFIG.usageChannelId = id; // mirror #sort reads it at once
    saveUsageChannelId(CONFIG_FILE, id);
    if (changed) void channelGuide.syncAll();
  },
  botMessages: async (id) => {
    const ch = await privateChannel(id);
    if (!ch || !("messages" in ch)) return null;
    const got = await ch.messages.fetch({ limit: 50 });
    return [...got.values()]
      .filter((m) => m.author.id === client.user?.id && !isChannelGuide(m.content))
      .map((m) => ({
        id: m.id,
        content: m.content,
        embeds: m.embeds.map((e) => ({
          title: e.title ?? undefined,
          description: e.description ?? undefined,
          color: e.color ?? undefined,
        })),
      }));
  },
  send: async (id, msg) => {
    const ch = await privateChannel(id);
    if (!ch) throw new Error(`usage channel ${id} not reachable`);
    return (await ch.send({ content: msg.content, embeds: msg.embeds, ...QUIET })).id;
  },
  edit: async (id, mid, msg) => {
    const ch = await privateChannel(id);
    if (!ch || !("messages" in ch)) throw new Error(`usage channel ${id} not reachable`);
    await ch.messages.edit(mid, { content: msg.content, embeds: msg.embeds, allowedMentions: { parse: [] } });
  },
  log,
});
client.once(Events.ClientReady, () => {
  setTimeout(() => void usageChannel.tick(), 20_000);
  setInterval(() => void usageChannel.tick(), USAGE_TICK_MS);
});
// Card usage-channel-billing-cycles (owner 2026-12-11): advance renewal reminders (3d, 1d), deduped per billing cycle.
const BILLING_REMINDERS_STATE_FILE = join(STATE_DIR, "billing-reminders-sent.json");
const runBillingReminders = async (): Promise<void> => {
  try {
    const cfg = loadBillingConfig();
    if (!cfg) return;
    const hits = checkDueBillingReminders(cfg, BILLING_REMINDERS_STATE_FILE);
    if (!hits.length) return;
    const ch = await privateChannel(BILLING_REMINDERS_CHANNEL_ID);
    if (!ch) {
      log(`billing-reminders: channel ${BILLING_REMINDERS_CHANNEL_ID} not reachable`);
      return;
    }
    const sentKeys: string[] = [];
    for (const hit of hits) {
      try {
        await ch.send({ content: hit.message, allowedMentions: { parse: [] } });
        sentKeys.push(hit.key);
        log(`billing-reminders: sent ${hit.key}`);
      } catch (err) {
        log(`billing-reminders: send failed for ${hit.key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (sentKeys.length) markBillingRemindersSent(BILLING_REMINDERS_STATE_FILE, sentKeys);
  } catch (err) {
    log(`billing-reminders: ${err instanceof Error ? err.message : String(err)}`);
  }
};
client.once(Events.ClientReady, () => {
  setTimeout(() => void runBillingReminders(), 30_000);
  setInterval(() => void runBillingReminders(), 15 * 60_000);
});
// Card jev-voice-warm-front: the resident light processes start with the bot (fast router on, `fastRouter.warm`).
client.once(Events.ClientReady, () => {
  if (!CONFIG.features.fastRouter || !fastSettings.warm) return;
  warmCall.start();
  warmText.start();
});
// Card answered-menu-clears-block (owner 2026-11-05): one repair at start. A card still blocked on a menu the owner
// already answered gets the answer, loses q and leaves the ⛔ Blocked list.
// Card ux-answer-moves-card (owner 2026-11-12): also, at start and every 10 min, a card that an answered ask set
// names (card=) and that still waits with no tracker write since the answer, so an answer the live path missed
// moves it too. Each pass writes only the cards it computed (`only`).
function repairAnswered(startup: boolean): void {
  try {
    const answers = answeredMenuIds(ASKS_FILE);
    const items = parseCards(readFileSync(ITEMS_FILE, "utf8"));
    const blockedAt = blockedReceipts(join(FM_DIR, "receipts"));
    const old = startup ? answeredBlockedRefs(items, answers, blockedAt) : [];
    const oldCards = items.filter((c) => c.id && old.includes(messageIdOf(c.q) ?? "")).map((c) => c.id!);
    const bySet = answeredCardRefs(items, asks.answeredCards(), blockedAt, { openMenus: openMenuMsgIds(ASKS_FILE) });
    const mids = [...new Set([...old, ...bySet.messageIds])];
    if (!mids.length) return;
    void markQueued({ messageIds: mids, itemIds: [] }, { log, answers, only: new Set([...oldCards, ...bySet.cards]) }).then((ids) => {
      if (!ids.length) return;
      log(`answered-blocked repair: ${ids.join(", ")}`);
      needsYou?.schedule(1_000);
    });
  } catch (e) {
    log(`answered-blocked repair: ${(e as Error).message}`);
  }
}
client.once(Events.ClientReady, () => {
  repairAnswered(true);
  setInterval(() => repairAnswered(false), 10 * 60_000);
  // Card autogrind-auto-decider: interrupted auto answer turns, then the daily digest check every 10 min.
  void resendAutoTurns().catch((e) => log(`auto-decide resend: ${(e as Error).message}`));
  setInterval(() => void autoDecideDigest().catch((e) => log(`auto-decide digest: ${(e as Error).message}`)), 10 * 60_000);
});
client.once(Events.ClientReady, () => {
  // Owner 2026-10-26 (no-unknown-channel): drop dead stack thread ids at startup and every 5 min; the next routed
  // message recreates the thread (StackRouter.thread). Boards never keep a dead id.
  const validate = () => void stackRouter.pruneGone((id) => client.channels.fetch(id), log).catch((e) => log(`router: prune: ${(e as Error).message}`));
  validate();
  setInterval(validate, 5 * 60_000);
  setInterval(() => void deleteStalePointers(), 60_000); // card delete-answered-pointers
  // Card ask-answer-once (owner 2026-11-10): close open copies of a question that is answered or asked twice.
  const sweep = () => {
    const r = asks.sweepRepeats();
    for (const c of r.closed) { answerLogged.add(c.setId); void editCopyMenus(c); }
    for (const c of r.duplicates) void editCopyMenus(c, "↪️ Duplicate of an earlier open copy of this question; answer that one.");
    for (const f of r.filled) {
      const mids = filledRepeatMessageIds(f);
      if (mids.length) void editCopyMenuIds(f.channelId, mids);
    }
    if (r.closed.length || r.duplicates.length) {
      log(`ask sweep: closed ${r.closed.length} answered repeat(s), ${r.duplicates.length} duplicate(s): ${[...r.closed, ...r.duplicates].map((c) => c.setId).join(",")}`);
      setTimeout(() => void deleteStalePointers(), 1_500);
    }
  };
  sweep();
  setInterval(sweep, 60_000);
});
client.once(Events.ClientReady, () => {
  // Card discord-charts: run owner messages the bot missed (state/replay.json, see src/replay.ts), once.
  for (const r of takeReplays(join(STATE_DIR, "replay.json"))) {
    void (async () => {
      const ch = await client.channels.fetch(r.channelId);
      if (!ch?.isTextBased()) throw new Error("not a text channel");
      const m = await ch.messages.fetch(r.messageId);
      if (!replayAllowed({ authorId: m.author.id, createdMs: m.createdTimestamp }, OWNER_ID)) throw new Error("not a recent owner message");
      // Only missed messages: skip one the bot already reacted to or answered (a reply that references it).
      if (m.reactions.cache.some((x) => x.me)) throw new Error("bot already reacted");
      const after = await ch.messages.fetch({ after: m.id, limit: 50 });
      if (after.some((x) => x.author.id === client.user?.id && x.reference?.messageId === m.id)) throw new Error("bot already answered");
      log(`replay: running missed owner message ${r.messageId} in ${r.channelId}`);
      // discord.js types emit() as never for gateway events; this re-emits one real fetched message.
      const bus = client as unknown as { emit(event: string, msg: unknown): boolean };
      bus.emit(Events.MessageCreate, m);
    })().catch((e) => log(`replay ${r.messageId}: skipped (${(e as Error).message})`));
  }
});
client.once(Events.ClientReady, (c) => {
  // Keep the ~1.5 s home-directory walk off the main thread: prime now, refresh every 50 s.
  void refreshDiscovery();
  void refreshSecretValues().finally(() => syncCoreSecrets());
  setInterval(() => { void refreshDiscovery(); void refreshSecretValues().finally(() => syncCoreSecrets()); }, 50_000);
  log(`READY as ${c.user.tag} (${c.user.id}); guilds=${c.guilds.cache.size}`);
  log(`mirror: ${mirror.entries.filter((e) => !e.archived).length} channels; messages never type into panes (quick-reply buttons do, guarded)`);
  // Card ux-ask-or-bounce: a terminal reply that asks the owner without an ask block gets a menu (listed choices,
  // yes/no) or goes back to the job with a "use an ask block" notice (once per channel per BOUNCE_COOLDOWN_MS).
  const bouncedAt = new Map<string, number>();
  const bouncing = new Set<string>();
  const replySeq = new Map<string, number>();
  // Questions already bounced or menu-posted per channel: a job that repeats the same free-text question in later
  // replies must not give the owner a second menu (owner 2026-11-14, "double question").
  const askedQuestions = new Map<string, AskedQuestion[]>();
  // Card egm-visuals-gate: a reply that names an EGM document without a picture gets a channel note and a picture
  // bounce to the job (own cooldown; the job queue drops it when an ask bounce for the same reply is queued).
  const pictureBouncedAt = new Map<string, number>();
  const post = async (channelId: string, text: string) => {
    const ch = await mirror.channel(channelId);
    if (!ch) return;
    // Card dead-channel-e2big-error-guard: send standalone turn-crash notices plainly without ask-gate, TTS, or shadow judge.
    if (text.startsWith("❌ **Agent turn crashed**")) {
      const content = prepareOutbound(text).messages[0]?.content.slice(0, 2000);
      if (content) await ch.send({ content, ...QUIET });
      return;
    }
    const gate = gateOwnerQuestion(text);
    // A newer terminal reply makes a bounce still waiting (or still being decided) for this pane stale.
    const seq = (replySeq.get(channelId) ?? 0) + 1;
    replySeq.set(channelId, seq);
    const paneNow = mirror.byChannel(channelId)?.paneId;
    // A dropped picture or shadow bounce is no question: only dropped ask bounces clear the pending question records.
    const askWaiting = !!paneNow && !!jobQueue.queues.get(paneNow)?.items.some((x) => x.bot && x.kind !== "picture" && x.kind !== "shadow");
    if (paneNow && jobQueue.dropBot(paneNow) > 0 && askWaiting) askedQuestions.set(channelId, dropPending(askedQuestions.get(channelId) ?? []));
    if (gate.kind !== "none") log(`ask gate ${channelId}: ${gate.kind} (${gate.question.slice(0, 80)})`);
    const sent = gate.kind === "menu" ? gate.text : text;
    // Same upload prediction as sendText: trusted mode uploads 📎 attach files; diagram blocks become PNGs.
    const pic = pictureCheck({ route: "mirror", text: sent, files: trusted() ? extractAttachments(sent).files.map((f) => f.path) : [], pane: paneNow }, log);
    const paneSink: SendSink = { messages: [], asks: [] };
    const last = await sendText(ch, sent, undefined, undefined, false, undefined, undefined, [], undefined, undefined, undefined, undefined, false, paneSink);
    if (last) terminalReplies.set(channelId, { id: last.id, url: last.url });
    // Card answer-shadow-jev: shadow terminal replies strictly after a delivered owner ask (never an earlier turn).
    const paneText = paneSink.lastText;
    const deliveredAsk = paneText ? deliveredPaneOwnerAsk.get(channelId) : undefined;
    const readyForShadow =
      Boolean(paneText && deliveredAsk) &&
      !jobQueue.hasOwnerItem(paneNow ?? "") &&
      isAfter(paneText!.id, deliveredAsk!.afterId);
    if (readyForShadow && paneText && deliveredAsk) {
      deliveredPaneOwnerAsk.delete(channelId);
      if (Date.now() - deliveredAsk.at <= PANE_ASK_TTL_MS) {
        const paneEntry = mirror.byChannel(channelId);
        const cleanReply = extractAsk(text.replace(/^🖥️ \*\*[^*]+\*\* · terminal reply\n/, "")).text;
        const paneParentId = ch.isThread() ? ch.parentId : null;
        const paneChName = paneEntry?.name ?? ("name" in ch && typeof ch.name === "string" ? ch.name : undefined);
        void runAnswerShadow({
          config: CONFIG.answerShadow,
          runKey: `pane:${channelId}:${deliveredAsk.msgId}`,
          channelId,
          askText: deliveredAsk.askText,
          answerText: cleanReply,
          answerContent: paneText.content,
          skip: {
            isVoice: deliveredAsk.isVoice,
            isMenuPick: deliveredAsk.isMenuPick,
            channelId,
            parentId: paneParentId,
            channelName: paneChName,
            authDropsChannelId: AUTH_DROPS_CHANNEL_ID,
            voiceChannelIds: [VOICE_CHANNEL_ID, VOICE_TRANSCRIPT_CHANNEL_ID],
            alertChannels: ALERT_CHANNELS,
          },
          judge: shadowJudge,
          nudgeCap: shadowNudgeCap,
          editAnswer: async (next) => {
            await paneText.edit({ content: next, allowedMentions: { parse: [] } });
          },
          nudge: async (prompt, res) => {
            if (replySeq.get(channelId) !== seq) return "skipped";
            const d = await mirror.decide(channelId, null, FIRSTMATE_CHANNEL_ID).catch(() => null);
            if (replySeq.get(channelId) !== seq) return "skipped";
            if (d?.mode !== "busy") return "ended";
            const queued = jobQueue.add(d.entry.paneId, {
              messageId: paneText.id,
              channelId,
              noteId: null,
              url: paneText.url,
              text: prompt,
              bot: true,
              kind: "shadow",
              shadowLine: formatShadowCardNote(res, "needs check"),
            });
            if (!queued) return "skipped";
            void jobQueue.tick();
            return "sent";
          },
          recordCard: paneEntry
            ? async (r, outcome, markNeedsCheck) => {
                await recordShadowCard({
                  paneId: paneEntry.paneId,
                  tab: paneEntry.tab,
                  note: formatShadowCardNote(r, outcome),
                  markNeedsCheck,
                  log,
                });
              }
            : undefined,
          log,
        });
      }
    }
    const picRoute = pictureBounceRoute({ miss: !!pic && !pic.picture, sent: !!last, pane: !!paneNow, lastAt: pictureBouncedAt.get(channelId), now: Date.now() });
    if (picRoute === "cooling") log(`egm picture ${channelId}: bounce cooling (${pic!.doc})`);
    if (picRoute === "bounce" && pic && last && paneNow) {
      const doc = pic.doc;
      pictureBouncedAt.set(channelId, Date.now());
      void (async () => {
        const note = await ch.send({ content: pictureNote(doc), ...QUIET }).catch(() => null);
        if (replySeq.get(channelId) !== seq) {
          pictureBouncedAt.delete(channelId);
          return void (note && (await note.delete().catch(() => undefined)));
        }
        let queued = false;
        try {
          queued = jobQueue.add(paneNow, { messageId: last.id, channelId, noteId: note?.id ?? null, url: last.url, text: pictureNotice(doc, { pane: paneNow }), bot: true, kind: "picture", note: PICTURE_DELIVERED });
        } catch (e) {
          log(`egm picture ${channelId}: bounce not queued (${(e as Error).message})`);
        }
        if (!queued) {
          pictureBouncedAt.delete(channelId);
          await note?.delete().catch(() => undefined);
        }
        log(`egm picture ${channelId}: bounce ${queued ? "queued" : "skipped"} (${doc})`);
      })().catch((e: Error) => log(`egm picture bounce ${channelId}: ${e.message}`));
    }
    if (gate.kind === "bounce" && last) {
      const question = gate.question;
      const repeat = isRepeatQuestion(question, askedQuestions.get(channelId) ?? [], Date.now());
      const remember = (pending: boolean) => askedQuestions.set(channelId, recordAsked(askedQuestions.get(channelId) ?? [], question, Date.now(), pending));
      const cooling = bouncing.has(channelId) || Date.now() - (bouncedAt.get(channelId) ?? 0) < BOUNCE_COOLDOWN_MS;
      if (!cooling && !repeat) bouncing.add(channelId);
      // Off the tail loop: decide() may ssh to the Mac. A bounce that cannot reach the job posts a fallback menu.
      void (async () => {
        const d = cooling || repeat ? null : await mirror.decide(channelId, null, FIRSTMATE_CHANNEL_ID).catch(() => null);
        const paneId = d?.mode === "busy" ? d.entry.paneId : null;
        const r = bounceRoute({ stale: replySeq.get(channelId) !== seq, cooling, live: !!paneId, ownerWaiting: !!paneId && jobQueue.hasOwnerItem(paneId), repeat });
        log(`ask gate ${channelId}: bounce -> ${r.route} (${r.why})`);
        if (r.route === "skip") return;
        if (r.route === "menu" || !paneId) {
          if (await sendText(ch, fallbackMenu(question))) remember(false);
          return;
        }
        const note = await ch.send({ content: BOUNCE_NOTE, ...QUIET }).catch(() => null);
        if (replySeq.get(channelId) !== seq) return void (note && (await note.delete().catch(() => undefined)));
        let queued = false;
        // Card egm-visuals-gate: the ask bounce replaces a waiting picture bounce for this reply; that picture request
        // never reaches the job, so its cooldown ends too.
        const replacesPicture = !!jobQueue.queues.get(paneId)?.items.some((x) => x.kind === "picture" && x.messageId === last.id);
        try {
          queued = jobQueue.add(paneId, { messageId: last.id, channelId, noteId: note?.id ?? null, url: last.url, text: bounceNotice(question, { pane: paneId }), bot: true, note: BOUNCE_DELIVERED, question });
        } catch (e) {
          log(`ask gate ${channelId}: bounce not queued (${(e as Error).message})`);
        }
        if (queued) {
          bouncedAt.set(channelId, Date.now());
          if (replacesPicture) pictureBouncedAt.delete(channelId);
          remember(true);
        } else {
          await note?.delete().catch(() => undefined);
          if (await sendText(ch, fallbackMenu(question))) remember(false);
        }
      })()
        .catch((e: Error) => log(`ask gate bounce ${channelId}: ${e.message}`))
        .finally(() => {
          if (!cooling && !repeat) bouncing.delete(channelId);
        });
    }
    // Card tts-on-demand: terminal replies get the 🔊 button too (owner: "under every response"); the header line is not spoken.
    // 🔊: sendText adds it to the last answer-text message (owner 2026-11-14).
  };
  // Owner 2026-10-15: one silent status message per pane turn, edited in place (privacy filter applied).
  // Orca #4 (owner 2026-10-19): it carries a "📜 Last 40 lines" button (edits add it to older messages too).
  // Owner 2026-10-28: and a ❌ Stop button (Esc into the pane, src/panestop.ts), so every terminal job can be stopped.
  const status = (channelId: string, text: string, msgId?: string): Promise<string | undefined> =>
    statusKeeper ? statusKeeper.lock(channelId, () => statusWrite(channelId, text, msgId && (mirror.statusMsg(channelId) ?? msgId))) : statusWrite(channelId, text, msgId);
  const statusWrite = async (channelId: string, text: string, msgId?: string): Promise<string | undefined> => {
    const ch = await mirror.channel(channelId);
    if (!ch) return msgId;
    const content = prepareOutbound(text).messages[0]?.content.slice(0, 2000) ?? "";
    const scroll = new ButtonBuilder().setCustomId(`${SB_PREFIX}${channelId}`).setLabel(`Last ${SCROLLBACK_LINES} lines`).setEmoji("📜").setStyle(ButtonStyle.Secondary);
    const inspect = new ButtonBuilder().setCustomId(jobInspectId({ kind: "channel", id: channelId })).setLabel("Inspect").setEmoji("🔍").setStyle(ButtonStyle.Secondary);
    const pane = mirror.byChannel(channelId);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(scroll, inspect);
    // Card status-stop-only-working: Stop only while the turn works (a finished card with Stop looked still running).
    if (pane && !pane.archived && isWorkingCard(text)) row.addComponents(new ButtonBuilder().setCustomId(paneStopId(pane)).setLabel("Stop").setEmoji("❌").setStyle(ButtonStyle.Danger));
    const components = [row];
    if (msgId && "messages" in ch) {
      const old = await ch.messages.fetch(msgId).catch(() => null);
      if (old) {
        await old.edit({ content, components, ...NO_PINGS });
        return msgId;
      }
    }
    return own(await ch.send({ content, components, ...QUIET })).id;
  };
  // Card job-status-last: keep the status card the last message (debounced move, stray cards deleted).
  // Card status-board-loop: the 📋 Master queue (FIRSTMATE) and ⏳ Queue boxes stay below the card; they never move it.
  const staysBelow = (content: string): boolean => isMasterBoard(content) || isBoardText(content) || isChannelGuide(content);
  statusKeeper = new StatusKeeper({
    log,
    staysBelow,
    move: async (channelId) => {
      const ch = await mirror.channel(channelId);
      if (!ch || !("messages" in ch)) return;
      const id = await moveCard(ch as unknown as CardChannel, client.user?.id, mirror.statusMsg(channelId), (c) => own(c as Message) as unknown as CardMsg, QUIET, staysBelow);
      if (id) mirror.setStatusMsg(channelId, id);
    },
  });
  void mirror.sync().then(async () => {
    void mirror.tail(post, status, onWatch, Date.now, onWait);
    // After a restart: one pass puts each live card last (2 s apart, gentle on rate limits; no-op when already last).
    const keeper = statusKeeper;
    for (const e of mirror.entries.filter((x) => !x.archived && x.progress?.msgId)) {
      await new Promise((r) => setTimeout(r, 2_000));
      await keeper?.lock(e.channelId, () => keeper.moveNow(e.channelId)).catch(() => undefined);
    }
  });
  setInterval(
    () =>
      void mirror.sync().then(async () => {
        await jobQueue.tick();
        for (const e of mirror.entries) {
          if (e.archived) {
            trackMirrorPane(e.paneId, e.channelId, "archive");
          } else if (!mirror.busy.has(e.channelId) && !jobQueue.queues.get(e.paneId)?.items.length) {
            trackMirrorPane(e.paneId, e.channelId, "idle");
          }
        }
        void syncJobStarts().catch((e) => log(`jobstart sync: ${(e as Error).message}`));
        void syncFinishedJobs().catch((e) => log(`finished jobs sync: ${(e as Error).message}`));
        void sweepEndedStackJobs().catch((e) => log(`stack-job sweep: ${(e as Error).message}`));
      }),
    15_000,
  ); // new/closed tabs (was 60 s)
  setTimeout(() => {
    void syncJobStarts().catch((e) => log(`jobstart sync: ${(e as Error).message}`));
    void syncFinishedJobs().catch((e) => log(`finished jobs sync: ${(e as Error).message}`));
  }, 5_000);
  setInterval(() => {
    void syncJobStarts().catch((e) => log(`jobstart sync: ${(e as Error).message}`));
    void syncFinishedJobs().catch((e) => log(`finished jobs sync: ${(e as Error).message}`));
  }, 12_000);
  setInterval(() => void mirror.tail(post, status, onWatch, Date.now, onWait).catch((e) => log(`tail error: ${(e as Error).message}`)), 1_000); // owner 2026-10-13: near-instant (was 5 s); tail() skips overlapping runs
  // Card job-channel-live-status-and-stack-subqueue: refresh Stack Sub-Queue boards in place every 12 s while a stack has running jobs (no-op when unchanged; never touches FIRSTMATE).
  const STACK_SUBQUEUE_REFRESH_MS = 12_000;
  setInterval(() => {
    if (!client.isReady()) return;
    const threads = { ...stackRouter.tracker.threads };
    for (const [stackName, threadId] of Object.entries(threads)) {
      if (!threadId || threadId === FIRSTMATE_CHANNEL_ID) continue;
      if (!boardBusyStacks.has(stackName)) continue;
      refreshStackSubQueueInPlace(stackName, threadId);
    }
  }, STACK_SUBQUEUE_REFRESH_MS);
  personalFeed?.start();
  aarQueue.start();
  if (CONFIG.features.crownLogin) setInterval(() => void crownLogin.tick().catch((e) => log(`crown tick: ${(e as Error).message}`)), 10 * 60_000);
  setTimeout(() => void limitWatch.tick().catch((e) => log(`limitwatch: ${(e as Error).message}`)), 20_000);
  setInterval(() => void limitWatch.tick().catch((e) => log(`limitwatch: ${(e as Error).message}`)), LIMIT_TICK_MS);
  setInterval(() => void approvals.tick().catch((e) => log(`approvals error: ${(e as Error).message}`)), 2_000);
  // P1: a drain ends by itself when the restart waiter stops renewing it; then start the waiting jobs.
  setInterval(() => {
    queue.kick();
    // Card omp-pause-button: a pause or resume from outside (CLI, after a reboot) redraws the boards once.
    const paused = readMaintPause() !== null;
    if (paused !== lastMaintPaused) {
      lastMaintPaused = paused;
      queueOrchestratorActor.send(paused ? { type: "PAUSE_ON", reason: readMaintPause()?.reason } : { type: "PAUSE_OFF" });
      log(`maintenance pause ${paused ? "on: queued jobs wait" : "off: queue runs"}`);
      masterQueue?.schedule(0, true);
      for (const ch of queueBoards.keys()) keepBoardLast(ch, 0);
    }
  }, 5_000);
  // Owner 2026-10-23 (Discord UX item 3): expired menus become "⌛ Expired · 🔁 Ask again".
  setTimeout(() => void editExpiredMenus().catch((e) => log(`expired menus: ${(e as Error).message}`)), 60_000);
  setInterval(() => void editExpiredMenus().catch((e) => log(`expired menus: ${(e as Error).message}`)), 10 * 60_000);
  // Card ux-button-janitor: buttons of closed menus, approvals no longer pending and dead secret forms (startup + hourly).
  // Startup waits for the expired-menu pass (1 min) and the secret-form leftover delete.
  setTimeout(() => void buttonJanitor(), 3 * 60_000);
  setInterval(() => void buttonJanitor(), 60 * 60_000);
  void restoreQueue().catch((e) => log(`queue restore: ${(e as Error).message}`));
  // The bot sits in 🎧 OMP Voice all the time; voice mode is on while the owner is there too.
  void (async () => {
    const ch = await c.channels.fetch(VOICE_CHANNEL_ID).catch(() => null);
    if (ch?.isVoiceBased()) await voicechat.stay(ch);
    const member = await c.guilds.cache.get(GUILD_ID)?.members.fetch(OWNER_ID).catch(() => null);
    if (member?.voice.channelId === VOICE_CHANNEL_ID) voicechat.ownerJoined();
  })().catch((e) => log(`voice join: ${(e as Error).message}`));
});
const localModel = new LocalModelChat({
  stateDir: STATE_DIR,
  log,
  send: async (text) => {
    const ch = await client.channels.fetch(LOCAL_MODEL_CHANNEL_ID);
    if (!ch?.isSendable()) throw new Error("🧠-local-model channel is not sendable");
    const m = await ch.send({ content: text, allowedMentions: { parse: [] } });
    return { edit: async (t: string) => void (await m.edit({ content: t, allowedMentions: { parse: [] } })) };
  },
});
/**
 * Owner 2026-10-19: pinned-model channels (🔓 qwen, Venice, local OMP) get the same Discord experience as Claude:
 * a ⚙️ Working… status with a Stop button and live elapsed time, messages during a run queue and run next, and the
 * answer goes through sendText (ask menus, dashboard link, attachments, copy blocks). The sandbox is unchanged.
 */
const LOSTOP_PREFIX = "lostop:";
function harnessDeps(channelId: string, workDir: string, modelLabel?: string) {
  const fetchCh = async () => {
    const ch = await client.channels.fetch(channelId);
    if (!ch?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    return ch;
  };
  const stopRow = () => [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${LOSTOP_PREFIX}${channelId}`).setLabel("Stop").setEmoji("❌").setStyle(ButtonStyle.Danger))];
  return {
    host: HOST_LABEL,
    send: async (text: string, o?: { progress?: boolean }) => {
      const ch = await fetchCh();
      const m = await ch.send({ content: text, components: o?.progress ? stopRow() : [], ...(o?.progress ? QUIET : NO_PINGS) });
      return { edit: async (t: string, final?: boolean) => void (await m.edit({ content: t, components: o?.progress && !final ? stopRow() : [], allowedMentions: { parse: [] } })) };
    },
    deliver: async (answer: string, runStartMs: number) => void (await sendText(await fetchCh(), answer, undefined, undefined, false, undefined, undefined, [], runStartMs, undefined, [workDir], modelLabel)),
    extraSystem: [
      "Discord bridge rules (you answer in the owner's private Discord channel):",
      ASK_BLOCK_RULE,
      `- To upload a file with your answer, write it under ${workDir} and put a line \`📎 attach: <absolute path>\` in the answer (max 10 MB each, up to 10 files).`,
      "- Keep answers concise and mobile-friendly Markdown. The owner can tap Stop at any time; messages sent during your turn run after it.",
    ].join("\n"),
  };
}
// 🧠-local-omp channels (config localOmpChannelIds): one LocalOmpChat per channel, each with its own session and work dir.
const localOmps = new Map(
  CONFIG.localOmpChannelIds.map((id, i) => [
    id,
    new LocalOmpChat({
      stateDir: STATE_DIR,
      ...instanceFor(i),
      tools: CONFIG.localOmpTools,
      log,
      ...harnessDeps(id, instanceFor(i).workDir, LOCAL_OMP_MODEL),
    }),
  ]),
);
// 🔓-openrouter-venice channels (owner 2026-10-19): same sandboxed turn, pinned to Venice Uncensored on OpenRouter.
CONFIG.veniceChannelIds.forEach((id, i) => {
  if (localOmps.has(id)) return;
  const suffix = i === 0 ? "" : `-${i + 1}`;
  localOmps.set(
    id,
    new LocalOmpChat({
      stateDir: STATE_DIR,
      key: `venice${suffix}`,
      workDir: join(homedir(), "discord-scratch", `venice${suffix}`),
      label: `${VENICE_LABEL}${suffix}`,
      profile: veniceProfile(),
      log,
      ...harnessDeps(id, join(homedir(), "discord-scratch", `venice${suffix}`), `${VENICE_PROVIDER}/${VENICE_MODEL_ID}`),
    }),
  );
});
// 🔓 FIRSTMATE uncensored channels (owner 2026-10-22): a coordinator session on Venice Uncensored 1.2.
// Own history and work dir; every role is that one model, so no Claude turn can happen here.
CONFIG.uncensoredChannelIds.forEach((id, i) => {
  if (localOmps.has(id)) return;
  const suffix = i === 0 ? "" : `-${i + 1}`;
  const workDir = join(homedir(), "discord-scratch", `uncensored${suffix}`);
  localOmps.set(
    id,
    new LocalOmpChat({
      stateDir: STATE_DIR,
      key: `uncensored${suffix}`,
      workDir,
      label: `${UNCENSORED_LABEL}${suffix}`,
      profile: uncensoredProfile(),
      tools: UNCENSORED_TOOLS,
      log,
      ...harnessDeps(id, workDir, `${UNCENSORED_PROVIDER}/${UNCENSORED_MODEL_ID}`),
    }),
  );
});
/** The sandboxed chat that owns this channel: a pinned 🧠/Venice channel. null = the normal trusted OMP path (any /models pick and the 🔓-unrestricted-qwen channel). */
function pinnedChatFor(channelId: string, parentId: string | null = null): LocalOmpChat | null {
  if (parentId && localOmps.has(parentId)) return null; // threads under a pinned channel are ignored
  return localOmps.get(channelId) ?? null;
}
/**
 * Owner text from a button, menu, voice answer or restored job in a pinned-model channel (or a thread of one):
 * hand it to that model. True = handled (never a Claude turn). Same decision as the MessageCreate routing.
 */
function routePinned(channel: Message["channel"], text: string): boolean {
  const parentId = channel.isThread() ? channel.parentId : null;
  if (parentId && localOmps.has(parentId)) return true; // threads under a pinned channel are ignored
  const lo = pinnedChatFor(channel.id, parentId);
  if (!lo) return false;
  if (text.trim()) lo.handle(text).catch((e) => log(`pinned owner turn: ${(e as Error).message}`));
  return true;
}
/** Open question menus: ONE source for the 🔔 Needs-you board and the 📋 Master queue (owner 2026-10-24, card mq-needs-menus). */
const needsMenuSource: MenuSource = {
  asksFile: join(STATE_DIR, "asks.json"),
  guildId: GUILD_ID,
  // Card open-question-needsyou: a cardless set finds the card of the job that runs in its channel.
  jobChannel: (t) => mirror.byJob(t)?.channelId,
  log,
  chanInfo: async (id) => {
    const ch = await client.channels.fetch(id).catch((e: Error) => (log(`open menus: fetch channel ${id}: ${e.message}`), null));
    if (!ch || ch.isDMBased()) return null;
    const name = "name" in ch && ch.name ? ch.name : "";
    const parent = ch.isThread() ? ch.parent : null;
    const pid = parent ? parent.parentId : "parentId" in ch ? ch.parentId : null;
    const archived = ARCHIVE_IDS.includes(pid ?? "") || (!!parent && ARCHIVE_IDS.includes(parent.id));
    const pane = mirror.byChannel(id);
    return { name, archived, trading: isTradingChannel(id, [name, parent?.name]), firstmate: id === FIRSTMATE_CHANNEL_ID, liveJob: !!pane && !pane.archived };
  },
};
/** 🔔-needs-you board (owner 2026-10-22, card needs-you-channel): kept as the channel's last message. */
// Owner 2026-10-27: #needs-you removed. Its 🔔 ping lines post in FIRSTMATE; the items live in the master queue.
const needsYou = FIRSTMATE_CHANNEL_ID
  ? new NeedsYouBoard({
      getChannel: async () => {
        const ch = await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null);
        // discord.js TextChannel satisfies the BoardChannel subset; the structural types differ in overloads.
        return ch?.isSendable() && "messages" in ch ? (ch as unknown as BoardChannel) : null;
      },
      botId: () => client.user?.id,
      itemsFile: process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json"),
      stateFile: join(STATE_DIR, "needs-you-state.json"),
      stepsCopy: join(FM_DIR, "needsteps.json"),
      dash: DASHBOARD_BASE_URL,
      log,
      ownerId: OWNER_ID,
      paused: () => !!readPause(),
      alertsOnly: true,
      // Card needsyou-no-dead-links: the stale-menu audit (🧹 lines to FIRSTMATE) reads the same menu source.
      asksFile: needsMenuSource.asksFile,
      chanInfo: needsMenuSource.chanInfo,
      guildId: needsMenuSource.guildId,
      closeMenus: closeStaleMenus,
      jobChannel: needsMenuSource.jobChannel,
    })
  : null;
/**
 * 📋 Master queue (owner 2026-10-23): every job (bot runs in all channels + FIRSTMATE cards with a job) in one
 * live board in the FIRSTMATE channel, kept at the bottom (only the ⏳ Queue box may sit below it).
 */
function masterJobView(id: number, label: string, preview: string | undefined): Omit<LiveJob, "state" | "since"> {
  const channelId = jobKeys.get(id) ?? "";
  const name = CHANNELS[channelId]?.name ?? label.split(" ", 1)[0]?.replace(/^#/, "");
  // Trading channels: no message text on the FIRSTMATE board (it can carry positions or account data).
  const title = isTradingChannel(channelId, [name]) ? `Trading job #${id}` : preview || label;
  const link = jobOwnerLinks.get(id) ?? jobLinks.get(id);
  const stack = jobStacks.get(id) ?? jobStacksFallback.get(id);
  return { id, title, channelId, ...(link ? { link } : {}), ...(stack ? { stack } : {}) };
}
/** Card `job` (Herdr pane/tab id or tab label) -> its mirrored Discord channel or tab name (agents.json, cached 30 s). */
let agentsCache: { at: number; list: Array<{ machine?: string; paneId?: string; tabId?: string; tab?: string; channelId?: string; archived?: boolean; sessionFile?: string; thinking?: string; progress?: { model?: string; thinking?: string; state?: string; subagents?: { done?: boolean }[] } }> } = { at: 0, list: [] };
/** Live rig Herdr panes/tabs (cached 30 s); null when Herdr did not answer. */
let herdrCache: { at: number; snap: { panes: HerdrPane[]; tabs: HerdrTab[]; boat: Set<string>; boatModels: Map<string, string> } | null } = { at: 0, snap: null };
function herdrSnapshot(): { panes: HerdrPane[]; tabs: HerdrTab[]; boat: Set<string>; boatModels: Map<string, string> } | null {
  if (Date.now() - herdrCache.at < 30_000) return herdrCache.snap;
  const run = (what: "pane" | "tab") => {
    const r = spawnSync("herdr", [what, "list"], { encoding: "utf8", timeout: 5_000 });
    return r.status === 0 ? r.stdout : "";
  };
  const panes = parseHerdrPanes(run("pane"));
  const tabs = panes ? parseHerdrTabs(run("tab")) : null;
  // Card mq-running-where: rig panes that wrap a Boat sandbox run a live fm-boat-worker process.
  const ps = panes && tabs ? spawnSync("ps", ["-eo", "args"], { encoding: "utf8", timeout: 5_000 }) : null;
  const boat = ps?.status === 0 ? boatWorkerPanes(ps.stdout) : new Set<string>();
  const boatModels = ps?.status === 0 ? boatWorkerModels(ps.stdout) : new Map<string, string>();
  herdrCache = { at: Date.now(), snap: panes && tabs ? { panes, tabs, boat, boatModels } : null };
  return herdrCache.snap;
}
function masterJobPlace(job: string): JobPlace | undefined {
  if (Date.now() - agentsCache.at > 30_000) {
    try {
      agentsCache = { at: Date.now(), list: JSON.parse(readFileSync(join(STATE_DIR, "agents.json"), "utf8")) };
    } catch {
      agentsCache = { at: Date.now(), list: [] };
    }
  }
  // Herdr ids are per host: a Mac pane can share a short id with a rig pane; card jobs are rig panes.
  const a = agentsCache.list.find((x) => (x.machine ?? "rig") === "rig" && (x.paneId === job || x.tabId === job || x.tab === job));
  // Owner 2026-10-24: a live pane without a mirror entry still names its tab; "closed tab" only when Herdr confirms it.
  const snap = herdrSnapshot();
  const live = snap ? herdrPlace(job, snap.panes, snap.tabs) : undefined;
  const host = jobHost(job, live, snap?.boat ?? new Set());
  // Card provider-logo-emoji: the model maker's logo for the job's own session (mirror entry), when known.
  // A Boat (⛵) job has no local session file: its worker's --model is the only source (card provider-logo-emoji).
  const boatModel = host === "boat" ? (snap?.boatModels.get(live?.session ?? "") ?? snap?.boatModels.get(job)) : undefined;
  const model = (a ? (a.progress?.model ?? sessionModel(a.sessionFile)) : undefined) ?? boatModel;
  // Owner pick 2026-11-22: 🐝×N = live subagents of the job's working turn.
  const bees = a?.progress?.state === "working" ? (a.progress.subagents ?? []).filter((x) => !x.done).length : 0;
  const think = a ? thinkMark(a.progress?.thinking ?? a.thinking ?? sessionThinking(a.sessionFile)) : "";
  const fast = a ? sessionFast(a.sessionFile, model) : false;
  const mark = model && makerOf(model) ? { mark: boardMark(model, loadProviderEmojis(STATE_DIR)) } : {};
  if (!a) return live ? { ...live, ...(host ? { host } : {}), ...mark } : host ? { host, ...mark } : undefined;
  return {
    ...(a.channelId && !a.archived ? { channelId: a.channelId } : {}),
    ...(a.tab ? { tab: a.tab } : live?.tab ? { tab: live.tab } : {}),
    ...(live?.gone ? { gone: true } : {}),
    ...(live?.session ? { session: live.session } : {}),
    ...(live?.agent ? { agent: live.agent } : {}),
    ...(host ? { host } : {}),
    ...mark,
    ...(bees ? { bees } : {}),
    ...(think ? { think } : {}),
    ...(fast ? { fast } : {}),
  };
}
/** Card stack-coverage: reopen or create a busy stack's thread (planThreadKeep); at most once per stack per 10 min. */
const stackThreadTried = new Map<string, number>();
function ensureStackThread(name: string): void {
  const now = Date.now();
  if (now - (stackThreadTried.get(name) ?? 0) < 600_000) return;
  const def = stackRouter.stack(name);
  if (!def || !FIRSTMATE_CHANNEL_ID || !client.isReady()) return;
  stackThreadTried.set(name, now);
  void (async () => {
    const parent = await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null);
    if (!parent || parent.type !== ChannelType.GuildText) return;
    const t = await stackRouter.thread(parent as Parameters<typeof stackRouter.thread>[0], def);
    log(`master queue: stack thread ready for ${name}: ${t.id}`);
    masterQueue?.schedule(5_000, true);
  })().catch((e) => { stackThreadTried.set(name, Date.now() + 1_200_000); /* failure: next try in 30 min, never a retry loop */ log(`master queue: stack thread ${name}: ${(e as Error).message}`); });
}
/**
 * Card ux-stable-threads-links: an idle stack's open thread goes back to the 1-hour auto-archive; once per stack per
 * 10 min. planThreadKeep plans again on every board refresh, so a change held back by this limit settles later.
 */
const stackThreadRelaxed = new Map<string, number>();
function relaxStackThread(name: string, id: string): void {
  const now = Date.now();
  if (now - (stackThreadRelaxed.get(name) ?? 0) < 600_000) return;
  stackThreadRelaxed.set(name, now);
  const t = client.channels.cache.get(id);
  if (!t?.isThread()) return;
  t.setAutoArchiveDuration(IDLE_ARCHIVE_MIN, "stack has no running or blocked job").then(
    () => log(`master queue: ${name} stack thread back to the 1-hour auto-archive`),
    (e: Error) => log(`master queue: ${name} stack thread auto-archive: ${e.message}`),
  );
}
/**
 * Card ux-stable-threads-links (owner 2026-11-12): one predicate for the whole stack-thread lifecycle. A stack with a
 * running, queued or blocked card job keeps its thread open (1-week auto-archive) and the owner in it; the router does
 * not archive it (opts.busy). When its last card job ends, the stack is transient again: the router archives the
 * thread after its 90 s grace (unless a chat job runs there) and the thread is back on the 1-hour auto-archive.
 */
function refreshStackSubQueueInPlace(stackName: string, threadId: string): void {
  if (threadId === FIRSTMATE_CHANNEL_ID) return;
  const ch = client.channels.cache.get(threadId);
  if (!ch?.isThread() || ch.archived || !ch.isSendable()) return;
  const run = (boardChains.get(threadId) ?? Promise.resolve())
    .then(async () => {
      const existing = queueBoards.get(threadId);
      const rendered = renderBoardWithComponents(threadId, existing?.recent ?? []);
      if (!stackBoardShouldWrite(threadId, rendered.agelessSig)) return;
      const target = queueBoards.get(threadId)?.msg ?? stackBoardMsg.get(threadId);
      if (target) {
        const edited = await target.edit({ content: rendered.text, components: rendered.rows, ...NO_PINGS }).catch(() => null);
        if (edited) {
          const qb = queueBoards.get(threadId);
          if (qb && qb.msg.id === target.id) {
            qb.msg = edited;
            qb.text = rendered.text;
          }
          stackBoardMsg.set(threadId, edited);
          stackBoardLastSig.set(threadId, rendered.agelessSig);
          stackBoardLastWriteAt.set(threadId, Date.now());
          return;
        }
        stackBoardMsg.delete(threadId);
      }
      const recent = await ch.messages.fetch({ limit: 15 }).catch(() => null);
      const boards = [...(recent?.values() ?? [])].filter((m) => m.author.id === client.user?.id && isBoardText(m.content));
      if (boards[0]) {
        const edited = await boards[0].edit({ content: rendered.text, components: rendered.rows, ...NO_PINGS }).catch(() => null);
        if (edited) {
          const qb = queueBoards.get(threadId);
          if (qb) {
            qb.msg = edited;
            qb.text = rendered.text;
          }
          stackBoardMsg.set(threadId, edited);
          stackBoardLastSig.set(threadId, rendered.agelessSig);
          stackBoardLastWriteAt.set(threadId, Date.now());
          return;
        }
      }
      const fresh = await ch.send({ content: rendered.text, components: rendered.rows, ...QUIET }).catch((e) => (log(`stack subqueue post ${stackName}: ${(e as Error).message}`), null));
      if (!fresh) return;
      const qb = queueBoards.get(threadId);
      if (qb) {
        qb.msg = fresh;
        qb.text = rendered.text;
      }
      stackBoardMsg.set(threadId, fresh);
      stackBoardLastSig.set(threadId, rendered.agelessSig);
      stackBoardLastWriteAt.set(threadId, Date.now());
      for (const old of boards) await boardDelete(() => old.delete()).catch(() => {});
    })
    .catch((e) => {
      log(`stack subqueue refresh ${stackName}: ${(e as Error).message}`);
    });
  boardChains.set(threadId, run);
}

function syncStackThreadBoard(stackName: string, threadId: string, busy: boolean): void {
  if (threadId === FIRSTMATE_CHANNEL_ID) return;
  const run = (boardChains.get(threadId) ?? Promise.resolve())
    .then(async () => {
      const existing = queueBoards.get(threadId);
      if (existing) {
        const rendered = renderBoardWithComponents(threadId, existing.recent);
        if (stripBoardAges(rendered.text) === stripBoardAges(existing.text) && !stackBoardShouldWrite(threadId, rendered.agelessSig)) return;
        await reprintBoard(threadId, false);
        return;
      }
      const ch = client.channels.cache.get(threadId);
      if (!ch?.isThread() || ch.archived || !ch.isSendable()) return;
      const rendered = renderBoardWithComponents(threadId, []);
      if (!stackBoardShouldWrite(threadId, rendered.agelessSig)) return;
      if (!stackBoardLastSig.has(threadId) && !busy) return;
      const recent = await ch.messages.fetch({ limit: 15 }).catch(() => null);
      const boards = [...(recent?.values() ?? [])].filter((m) => m.author.id === client.user?.id && isBoardText(m.content));
      const newestNonGuide = findNewestNonGuide(recent?.values() ?? [], client.user?.id, isChannelGuide);
      if (boards[0] && newestNonGuide?.id === boards[0].id) {
        const edited = await boards[0].edit({ content: rendered.text, components: rendered.rows, ...NO_PINGS }).catch(() => null);
        if (edited) {
          stackBoardMsg.set(threadId, edited);
          stackBoardLastSig.set(threadId, rendered.agelessSig);
          stackBoardLastWriteAt.set(threadId, Date.now());
          return;
        }
      }
      if (!boards.length && !busy) return;
      const fresh = await ch.send({ content: rendered.text, components: rendered.rows, ...QUIET }).catch((e) => (log(`stack board post ${stackName}: ${(e as Error).message}`), null));
      if (!fresh) return;
      stackBoardMsg.set(threadId, fresh);
      stackBoardLastSig.set(threadId, rendered.agelessSig);
      stackBoardLastWriteAt.set(threadId, Date.now());
      for (const old of boards) await boardDelete(() => old.delete()).catch(() => {});
    })
    .catch((e) => {
      log(`stack board sync ${stackName}: ${(e as Error).message}`);
    });
  boardChains.set(threadId, run);
}
function keepStackThreads(rows: { key: string; stack?: string; state: string }[], now: number): void {
  const before = boardBusyStacks;
  boardBusyStacks = activeStacks(rows);
  const threads = { ...stackRouter.tracker.threads };
  const cached = (id: string | undefined) => {
    const t = id ? client.channels.cache.get(id) : undefined;
    return t?.isThread() ? t : undefined;
  };
  for (const s of before) if (!boardBusyStacks.has(s)) stackRouter.closeIfEmpty(s, cached(threads[s]));
  // A stack that turns busy again may reopen at once (the 10-min limit is for retries, not for a new busy period).
  for (const s of boardBusyStacks) if (!before.has(s)) stackThreadTried.delete(s);
  const plan = planThreadKeep(boardBusyStacks, threads, (id) => {
    const t = cached(id);
    return t ? { archived: t.archived, autoArchiveDuration: t.autoArchiveDuration } : undefined;
  });
  for (const s of plan.open) ensureStackThread(s);
  for (const s of plan.relax) relaxStackThread(s, threads[s]!);
  void threadFollow.tick(boardBusyStacks, threads, now);
  for (const [stackName, threadId] of Object.entries(threads)) {
    if (!threadId) continue;
    syncStackThreadBoard(stackName, threadId, boardBusyStacks.has(stackName));
  }
}
// Card stack-thread-follow: the owner joins stack threads with work (sidebar); removing is off (owner 2026-11-07).
const threadFollow = new ThreadFollow({
  join: async (id, active) => {
    const ch = await client.channels.fetch(id);
    if (!ch?.isThread()) return false;
    if (ch.archived) {
      // Owner 2026-11-07: never reopen an idle stack thread just to add the owner (threads stay transient).
      if (!active) return false;
      await ch.setArchived(false, "stack has a running job");
      seenGuideTargets.add(id);
      channelGuide.schedule(id);
    }
    await ch.members.add(OWNER_ID);
    return true;
  },
  leave: async (id) => {
    const ch = await client.channels.fetch(id);
    if (ch?.isThread()) await ch.members.remove(OWNER_ID);
  },
}, log, join(STATE_DIR, "thread-follow.json"));
// Card dedicated-master-queue-channel (owner 2026-12-06): 📋-master-queue next to FIRSTMATE hosts the live Master Queue board.
let masterQueueChannelId = CONFIG.masterQueueChannelId ?? "";
const masterQueueChannel = new MasterQueueChannelResolver({
  getChannelId: () => masterQueueChannelId,
  createChannel: async () => {
    const fm = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
    const guild = await client.guilds.fetch(GUILD_ID);
    const parent = fm && "parentId" in fm ? fm.parentId : null;
    const position = fm && "position" in fm && typeof fm.position === "number" ? fm.position + 1 : undefined;
    const ch = await guild.channels.create({ name: MASTER_QUEUE_CHANNEL_NAME, type: ChannelType.GuildText, parent, ...(position !== undefined ? { position } : {}), topic: "Live Master Queue board, updated automatically by the bot." });
    return ch.id;
  },
  saveChannelId: (id) => {
    const changed = masterQueueChannelId !== id;
    masterQueueChannelId = id;
    CONFIG.masterQueueChannelId = id; // mirror #sort reads it at once
    saveMasterQueueChannelId(CONFIG_FILE, id);
    if (changed) void channelGuide.syncAll();
  },
  log,
});
// Card finished-jobs-channel (owner 2026-12-09): ✅-finished-jobs directly under FIRSTMATE hosts itemized completion reports.
let finishedJobsChannelId = CONFIG.finishedJobsChannelId ?? "";
const finishedJobsChannel = new FinishedJobsChannelResolver({
  getChannelId: () => finishedJobsChannelId,
  createChannel: async () => {
    const fm = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
    const guild = await client.guilds.fetch(GUILD_ID);
    const parent = (fm && "parentId" in fm && fm.parentId) ? fm.parentId : "1450000000264241152";
    const position = fm && "position" in fm && typeof fm.position === "number" ? fm.position + 1 : undefined;
    const ch = await guild.channels.create({
      name: FINISHED_JOBS_CHANNEL_NAME,
      type: ChannelType.GuildText,
      parent,
      ...(position !== undefined ? { position } : {}),
      topic: "Automatic itemized completion reports for every finished job.",
    });
    return ch.id;
  },
  saveChannelId: (id) => {
    const changed = finishedJobsChannelId !== id;
    finishedJobsChannelId = id;
    CONFIG.finishedJobsChannelId = id; // mirror #sort reads it at once
    if (!CONFIG.keepChannelIds.includes(id)) CONFIG.keepChannelIds.push(id);
    saveFinishedJobsChannelId(CONFIG_FILE, id);
    if (changed) void channelGuide.syncAll();
  },
  log,
});
/** Card routed-rows-short & mq-all-owner-prompts-log: Haiku key + unified owner-prompts store. */
const routedKey = ompAnthropicKey(OMP_BIN);
const ownerPrompts = new OwnerPromptsStore({
  ledgerFile: join(STATE_DIR, "owner-prompts.jsonl"),
  exportFile: process.env.OMP_FM_PROMPTS ?? join(FM_DIR, "prompts.json"),
  stacks: () => stackRouter.cfg.stacks,
  onChange: (urgent) => {
    masterQueue?.schedule(urgent ? 4_000 : 5_000, false);
  },
  log,
});
function promptChannelName(channelId: string, fallback?: string): string | undefined {
  if (fallback) return fallback === "DM" || fallback.startsWith("#") ? fallback : `#${fallback}`;
  const cached = client.channels.cache.get(channelId) as { name?: string } | undefined;
  return cached?.name ? `#${cached.name}` : undefined;
}
function cardForMirroredPane(paneId?: string, tab?: string): FmCard | undefined {
  if (!paneId && !tab) return undefined;
  const cards = readCards(ITEMS_FILE);
  if (!cards) return undefined;
  return cards.find((c) => {
    const jobs = Array.isArray(c.job) ? c.job : typeof c.job === "string" ? c.job.split(",") : [];
    return jobs.some((j) => {
      const t = j.trim();
      return (paneId && t === paneId) || (tab && t === tab);
    });
  });
}
async function summarizeOwnerPrompt(primaryId: string, expectedText: string): Promise<boolean> {
  const existing = ownerPrompts.get(primaryId);
  if (!existing || existing.id !== primaryId || existing.private || existing.noSummarize || existing.origin === "auth-drops") return false;
  if (existing.text !== expectedText) return false;
  const summary = await summarizeRouted(expectedText, { keyFn: routedKey });
  if (!summary) return false;
  return ownerPrompts.setSummary(primaryId, summary, expectedText);
}
function maybeSummarizeOwnerPrompt(anyMsgId: string): void {
  const existing = ownerPrompts.get(anyMsgId);
  if (!existing || existing.private || existing.noSummarize || existing.origin === "auth-drops" || existing.summary) return;
  const singleLine = existing.text.replace(/\s+/g, " ").trim();
  if (!singleLine || (/^(\(|Attachment:)/.test(singleLine) && existing.attachmentCount)) return;
  if (!/https?:\/\/[^\s>]+/i.test(singleLine) && singleLine.length <= 30) return;
  void summarizeOwnerPrompt(existing.id, existing.text);
}
function recordOwnerPrompt(input: RecordOwnerPromptInput, deferSummary = false): void {
  const res = ownerPrompts.record(input);
  if (!deferSummary && res.needsSummary) void summarizeOwnerPrompt(res.entry.id, res.entry.text);
}
const masterQueue = (FIRSTMATE_CHANNEL_ID || masterQueueChannelId)
  ? new MasterQueueBoard({
      getChannel: async () => {
        const id = await masterQueueChannel.resolve();
        if (!id) return null;
        const ch = await client.channels.fetch(id).catch(() => null);
        return ch?.isSendable() && "messages" in ch ? (ch as unknown as BoardChannel) : null;
      },
      botId: () => client.user?.id,
      jobs: () => {
        const st = queue.status();
        return [
          ...st.running.map((j) => ({ ...masterJobView(j.id, j.label, j.preview), state: j.state, since: j.since })),
          ...st.queued.map((j) => ({ ...masterJobView(j.id, j.label, j.preview), state: j.state, since: j.since })),
        ];
      },
      mayBeBelow: (m) => isBoardText(m.content) || isAlert(m.content) || isChannelGuide(m.content), // 🔔 needs-you pings and Channel Guide may sit below
      // Owner 2026-11-03: no context lines on the Master queue (neither FIRSTMATE nor stacks).
      notice: () => [maintLine(readMaintPause(), Date.now()), pauseLine(readPause(), Date.now())].filter(Boolean).join("\n"),
      // Card fm-autogrind (owner 2026-11-07): "🤖 auto-started N" daily line below 🏁 Finished.
      // Card mq-all-owner-prompts-log: last 5 genuine owner prompts + clickable link to full prompts log.
      summary: () => [autogrindLine(readAutogrind(), DASHBOARD_BASE_URL), ownerPrompts.lastPromptsLine(DASHBOARD_BASE_URL, (name) => stackRouter.stack(name)?.emoji)].filter(Boolean).join("\n"),
      components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) => {
        // Owner 2026-11-01: show ⏸️ Pause all only while work runs (bot jobs or running cards); ▶️ Resume all while paused.
        // Test allowlist pause (card pause-all-live-button-check) also shows ▶️.
        // Card master-queue-instant-toggle-cache: global control state is only rendered when includeControls is true;
        // skip reading pause/items/autogrind files on section-toggle-only pages.
        const paused = includeControls && (readMaintPause() !== null || pauseall.readState(PAUSE_TEST_STATE) !== null);
        const active = includeControls ? masterWorkActive() : false;
        const autogrindOn = includeControls ? readAutogrind().on : false;
        // Card master-queue-collapsible-sections: each section page gets its own Show all / Hide toggle directly underneath;
        // global controls (⏸️ Pause / ▶️ Resume, 🤖 Autogrind) attach to the Running page (or last page when Running=0).
        return toActionRows(pageButtons(section ?? null, includeControls, paused, active, autogrindOn, meta ?? COLLAPSED_META)).map((r) => r.toJSON());
      },
      stackEmoji: (name: string) => stackRouter.stack(name)?.emoji,
      itemsFile: process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json"),
      guildId: GUILD_ID,
      receiptsDir: join(FM_DIR, "receipts"),
      stateFile: join(STATE_DIR, "master-queue.json"),
      dash: DASHBOARD_BASE_URL,
      log,
      menus: needsMenuSource,
      onRows: (rows, now) => keepStackThreads(rows, now),
      resolvers: {
        guild: GUILD_ID,
        // Owner 2026-11-03 (card stack-coverage): a row links its stack thread when it is open. Busy stacks get an
        // open thread from keepStackThreads (onRows); the next board post links it.
        stackChannel: (s) => stackRouter.tracker.threads[s],
        // Card firstmate-stack-no-jobs: an archived stack thread still links (by URL) until keepStackThreads reopens it.
        stackUrl: (s) => (stackRouter.tracker.threads[s] && GUILD_ID ? `https://discord.com/channels/${GUILD_ID}/${stackRouter.tracker.threads[s]}` : undefined),
        job: (job) => masterJobPlace(job),
        areaStack: (area) => {
          const a = area.toLowerCase().trim();
          const pre = a.split(":")[0]!.trim();
          return stackRouter.cfg.stacks.find((s) => [a, pre].some((x) => x && (x === s.name || s.areas.some((y) => y.toLowerCase() === x))))?.name;
        },
      },
    })
  : null;
// Card finished-jobs-channel (owner 2026-12-09) & stack-board-mq-format-and-channel-guide (owner 2026-12-15):
// sticky Channel Guide footer at the bottom of the 5 core channels plus every active stack thread and stack channel.
const coreChannelIds = (): string[] =>
  [masterQueueChannelId, FIRSTMATE_CHANNEL_ID, finishedJobsChannelId, usageChannelId, AUTH_DROPS_CHANNEL_ID].filter(Boolean);
const channelGuide = new ChannelGuideBoard({
  getChannelIds: coreChannelIds,
  getTargetChannelIds: () => collectChannelGuideTargets(coreChannelIds(), stackRouter.tracker.threads, stackRouter.cfg.stacks),
  getChannel: async (id) => {
    const cached = client.channels.cache.get(id);
    const isCoreOrMapped =
      coreChannelIds().includes(id) || stackRouter.cfg.stacks.some((s) => s.channelIds.includes(id));
    // Active threads are populated in cache at GUILD_CREATE; avoid wasted REST fetches for archived stack threads.
    if (!cached && !isCoreOrMapped) return null;
    const ch = cached ?? (await client.channels.fetch(id).catch(() => null));
    if (!ch?.isSendable() || !("messages" in ch)) return null;
    if (ch.isThread() && (ch.archived || ch.locked)) return null;
    return ch as unknown as ChannelGuideTarget;
  },
  botId: () => client.user?.id,
  quietFlags: MessageFlags.SuppressNotifications,
  debounceMs: 2200,
  maxWaitMs: 4500,
  syncDelayMs: 250,
  log,
});
/** Job id -> its reply thread in an alert channel; archived 90 s after its last job ends (owner 2026-10-23). */
const transientThreads = new Map<number, { id: string; archived: boolean | null; setArchived: (v: boolean, reason?: string) => Promise<unknown> }>();
/**
 * Owner 2026-10-24: alert-channel threads must not sit there. Every 2 min, archive each active thread in #needs-you and
 * alert channels that has no queued/running job and no message in the last 2 min (covers restarts and paths that
 * never registered the thread, e.g. triage and voice notes).
 */
setInterval(() => {
  const parents = new Set([NEEDS_YOU_CHANNEL_ID, ...Object.keys(ALERT_CHANNELS)].filter(Boolean));
  if (!parents.size || !client.isReady()) return;
  void (async () => {
    const guild = await client.guilds.fetch(GUILD_ID).catch(() => null);
    const act = await guild?.channels.fetchActiveThreads().catch(() => null);
    if (!act) return;
    const st = queue.status();
    const busy = new Set([...st.running, ...st.queued].map((j) => jobKeys.get(j.id)).filter(Boolean));
    const withMenu = asks.openChannels();
    // Card server-full-auto-drop (2026-11-07): a pane's own 🧵 thread (thread fallback, in #omp-alerts) stays open while
    // the pane lives; archiving it made every status edit fail with "Thread is archived".
    const paneThreads = mirror.paneThreadIds();
    for (const t of act.threads.values()) {
      if (!t.parentId || !parents.has(t.parentId) || busy.has(t.id) || withMenu.has(t.id) || paneThreads.has(t.id) || t.archived) continue;
      const last = t.lastMessageId ? Number((BigInt(t.lastMessageId) >> 22n) + 1420070400000n) : (t.createdTimestamp ?? 0);
      if (Date.now() - last < 120_000) continue;
      await t.setArchived(true, "idle alert-channel thread").then(() => log(`archived idle alert thread ${t.id}`), (e) => log(`archive idle thread ${t.id}: ${(e as Error).message}`));
    }
  })();
}, 120_000).unref();
function closeTransientThread(jobId: number): void {
  const th = transientThreads.get(jobId);
  transientThreads.delete(jobId);
  if (!th) return;
  setTimeout(() => {
    if ([...transientThreads.values()].some((x) => x.id === th.id) || th.archived || mirror.paneThreadIds().has(th.id)) return;
    th.setArchived(true, "alert-channel reply finished").then(() => log(`archived finished alert thread ${th.id}`), (e) => log(`archive alert thread ${th.id}: ${(e as Error).message}`));
  }, 90_000);
}
// Card mq-retry-count: the Finished row's view is snapshotted at settle and written after onDone (src/masterqueue.ts).
const finishHooks = masterFinishHooks({
  view: masterJobView,
  finished: (id, state, view) => masterQueue?.finished(id, state, view),
  takeAutoRetry: (id) => autoRetryIds.delete(id),
  isShuttingDown: () => shuttingDown,
});
queue.onSettled = (j) => {
  finishHooks.settled(j); // before the deletes below: it reads jobOwnerLinks/jobStacks
  // Card sma-bot-lost-turns: a run that ends during the shutdown runs again after the start; it did not finish.
  if (shuttingDown) return;
  closeTransientThread(j.id);
  jobOwnerLinks.delete(j.id);
  stackRouter.ended(j.id, j.state);
  fmJobSettled(j.id, j.state);
  jobStacks.delete(j.id);
};
queue.onFinished = finishHooks.done;

// ─── FIRSTMATE clean channel (owner 2026-11-14, card fm-clean-channel; docs/designs/fm-clean-channel.md) ───
const FM_CLEAN_DIR = join(STATE_DIR, "fm-clean");
const FM_DELETED_PAGE = join(FM_DIR, "deleted", "index.html");
const FM_DELETED_URL = DASHBOARD_BASE_URL ? `${DASHBOARD_BASE_URL.replace(/\/firstmate\/?$/, "").replace(/\/$/, "")}/firstmate/deleted/` : "";
const FM_COPY_HEADER = `📨 **From FIRSTMATE**${FM_DELETED_URL ? ` · 🗂️ [Deleted messages](<${FM_DELETED_URL}>)` : ""}`;
const FM_REROUTE = "fmclean:reroute:";
const FM_REROUTE_PICK = "fmclean:rr:";
/** Owner messages whose routing failed (judge outage): never tracked, never deleted. */
const fmNoTrack = new Set<string>();
let fmJudgeAlert: { msg: Message; count: number; at: number } | undefined;

function fmLink(channelId: string, id: string): string {
  return `https://discord.com/channels/${GUILD_ID}/${channelId}/${id}`;
}
/** Content of a message that a text + file copy cannot carry (forwarded snapshot, sticker, poll). */
function fmExtras(m: Message): Extras {
  return { snapshots: (m.messageSnapshots?.size ?? 0) > 0, stickers: m.stickers.size > 0, poll: Boolean(m.poll) };
}
function fmFiles(m: Message): SourceFile[] {
  return [...m.attachments.values()].map((a) => ({ url: a.url, name: a.name ?? "file", size: a.size }));
}
function fmRerouteRow(ownerMsgId: string): ActionRowBuilder<ButtonBuilder>[] {
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`${FM_REROUTE}${ownerMsgId}`).setStyle(ButtonStyle.Secondary).setLabel("↩️ wrong stack"))];
}
function fmAlert(text: string): void {
  void (async () => {
    const ch = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
    if (ch?.isSendable()) await ch.send({ content: text.startsWith("🔔 ") ? text : `🔔 ${text}`, ...QUIET }).catch((e: Error) => log(`fm-clean: alert failed: ${e.message}`));
  })();
}
/** Shown on an owner message while the router judge decides (card router-judge-timeout). */
const ROUTING_EMOJI = "🔄";
/** One 🔔 notice per judge outage (edited with a count within 30 min). The message stays and FIRSTMATE answers it. */
async function fmJudgeFailed(msg: Message, why: string): Promise<void> {
  fmNoTrack.add(msg.id);
  // Persisted: a restored job after a restart must not track (and later delete) this message either.
  fmCleaner?.track({ id: msg.id, kind: "owner-local", state: "held", held: "judge-failed", channelId: msg.channelId, pairId: msg.id });
  const now = Date.now();
  // Card router-judge-timeout: worded as the action taken, not as a failure.
  const text = (n: number) => `🔔 Kept ${n === 1 ? "in FIRSTMATE" : `${n} messages in FIRSTMATE`}; answering here (router ${why.slice(0, 120)}). Nothing is deleted.`;
  if (fmJudgeAlert && now - fmJudgeAlert.at < 30 * 60_000) {
    fmJudgeAlert.count++;
    fmJudgeAlert.at = now;
    await fmJudgeAlert.msg.edit({ content: text(fmJudgeAlert.count) }).catch(() => {});
    return;
  }
  if (msg.channel.isSendable()) {
    const m = await msg.channel.send({ content: text(1), ...QUIET }).catch(() => null);
    if (m) fmJudgeAlert = { msg: m, count: 1, at: now };
  }
}
/** Cards whose src (fm field) or q (fm q) links this message id. */
function fmCardsLinking(messageId: string): CardRef[] | null {
  const cards = readCards(ITEMS_FILE);
  if (!cards) return null; // unreadable (e.g. mid-write): unknown = keep
  return cards.flatMap((c) => (["src", "q"] as const).filter((f) => linksMessage((c as unknown as Record<string, unknown>)[f], messageId)).map((field) => ({ id: c.id, field })));
}
async function fmSetCard(card: CardRef, url: string): Promise<boolean> {
  const { FM_AUTO: _auto, ...base } = process.env;
  const args = card.field === "q" ? ["q", card.id, url] : ["field", card.id, "src", url];
  return execFileAsync(FM_BIN, args, { env: { ...base, FM_BY: "bot:fm-clean" }, timeout: 15_000 }).then(
    () => true,
    (e: Error) => (log(`fm-clean: fm ${args.join(" ")}: ${e.message.slice(0, 200)}`), false),
  );
}
/** The 📁 FIRSTMATE archive thread (find or create; id kept in fm-clean/archive-thread.txt). */
async function fmArchiveThread(): Promise<ThreadChannel | null> {
  const ch = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
  if (!ch || ch.type !== ChannelType.GuildText) return null;
  const file = join(FM_CLEAN_DIR, "archive-thread.txt");
  const id = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  if (id) {
    const t = await client.channels.fetch(id).catch(() => null);
    if (t?.isThread()) {
      if (t.archived) await t.setArchived(false).catch(() => {});
      return t;
    }
  }
  const t = await ch.threads.create({ name: "📁 FIRSTMATE archive", autoArchiveDuration: 10080, reason: "FIRSTMATE clean channel (card fm-clean-channel)" }).catch((e: Error) => (log(`fm-clean: archive thread: ${e.message}`), null));
  if (t) {
    mkdirSync(FM_CLEAN_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(file, t.id);
  }
  return t;
}
/** Copy an owner-local pair (owner message + answers) to the archive thread; the canonical copy is the first part. */
async function fmArchive(group: FmEntry[]): Promise<{ copyUrl: string; copyId: string } | null> {
  const ch = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
  if (!ch || !("messages" in ch)) return null;
  const t = await fmArchiveThread();
  if (!t) return null;
  let first: Message | undefined;
  for (const e of group) {
    const m = await ch.messages.fetch(e.id).catch(() => null);
    if (!m) {
      log(`fm-clean: archive: message ${e.id} not readable; pair kept`);
      return null;
    }
    const ex = fmExtras(m);
    if (ex.snapshots || ex.stickers || ex.poll) {
      log(`fm-clean: archive: message ${e.id} has content a copy cannot carry; pair kept`);
      return null;
    }
    const who = m.author.id === client.user?.id ? "FIRSTMATE" : "Owner";
    const header = `${who === "Owner" ? "🗣️" : "💡"} **${who}** · <t:${Math.floor(m.createdTimestamp / 1000)}:f>`;
    const r = await postCopy(t, { header, body: m.content, files: fmFiles(m), extras: fmExtras(m), storeDir: join(FM_CLEAN_DIR, "files", m.id) }).catch((err: Error) => (log(`fm-clean: archive copy ${m.id}: ${err.message}`), null));
    if (!r || !r.check.ok) {
      log(`fm-clean: archive copy ${m.id} incomplete (${r?.check.reason ?? "send failed"}); pair kept`);
      return null;
    }
    first ??= r.canonical;
  }
  return first ? { copyUrl: fmLink(t.id, first.id), copyId: first.id } : null;
}
const fmCleaner: FmCleaner | undefined = FIRSTMATE_CHANNEL_ID
  ? new FmCleaner({
      ledger: new Ledger(join(FM_CLEAN_DIR, "ledger.jsonl")),
      enabled: () => false, // card fm-no-deletes-all (owner 2026-11-22): FIRSTMATE keeps every message; fm-clean stays off
      world: () => ({
        voice: voicechat.ownerInCall || voicechat.active,
        menuOpen: (ids) => {
          const want = new Set(ids);
          // Card fm-asks-never-in-firstmate (review F2): a FIRSTMATE menu moved to the questions channel holds its pair too.
          return asks
            .openSets()
            .filter((st) => st.channelId === FIRSTMATE_CHANNEL_ID || st.relay?.channelId === FIRSTMATE_CHANNEL_ID)
            .some((st) => [st.sourceId, st.relay?.messageId].some((x) => x && want.has(x)) || (st.answerIds ?? []).some((x) => want.has(x)) || Object.values(st.messageIds ?? {}).some((x) => want.has(x)) || (st.partIds ?? []).some((x) => want.has(x)));
        },
        jobActive: (e) => {
          // Saved for restore (also before restoreQueue re-queued it) counts as active.
          if (savedJobs.toRestore().some((j) => j.messageId === e.id || j.id === e.jobId)) return true;
          if (e.jobId === undefined) return false;
          const st = queue.status();
          return [...st.running, ...st.queued].some((j) => j.id === e.jobId);
        },
      }),
      cardsLinking: fmCardsLinking,
      setCard: fmSetCard,
      deleteMessage: async (channelId, id) => {
        const ch = await client.channels.fetch(channelId).catch(() => null);
        if (!ch || !("messages" in ch)) return "error";
        return ch.messages.delete(id).then(
          () => "ok" as const,
          (e: { code?: number; message?: string }) => (e?.code === 10008 ? ("gone" as const) : (log(`fm-clean: delete ${id}: ${e.message}`), "error" as const)),
        );
      },
      archive: fmArchive,
      alert: fmAlert,
      log,
      changed: () => {
        try {
          writeDeletedPage(FM_DELETED_PAGE, fmCleaner!.d.ledger.all());
        } catch (e) {
          log(`fm-clean: page: ${(e as Error).message}`);
        }
        masterQueue?.schedule(2000);
      },
    })
  : undefined;
stackRouter.resolveDeleted = (id) => fmCleaner?.resolve(id);
/** Switch-on time: messages posted before it are never deleted (non-goal), also when a restored job replays them. */
const FM_SINCE = (() => {
  const f = join(FM_CLEAN_DIR, "since.txt");
  try {
    if (existsSync(f)) return Number(readFileSync(f, "utf8").trim()) || Date.now();
    mkdirSync(FM_CLEAN_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(f, String(Date.now()));
  } catch {}
  return Date.now();
})();
/** Card fm-clean-channel: a FIRSTMATE root turn (FIRSTMATE answers it) is recorded when it is queued.
 *  Card mq-routed-list-gaps: an owner prompt (not a menu answer or short reply) also gets a title, so the Master
 *  queue shows it as a 📋 Routed row. */
function fmTrackLocal(msg: Message, jobId: number, o: { owner: boolean; reply: boolean; text: string; menu: boolean } = { owner: false, reply: false, text: "", menu: false }): void {
  if (!fmCleaner || msg.channelId !== FIRSTMATE_CHANNEL_ID || msg.createdTimestamp < FM_SINCE) return;
  if (msg.components.length || isAlert(msg.content) || isBoardText(msg.content) || isMasterBoard(msg.content)) return; // menus, alerts, boards stay
  const row = o.owner ? localPromptTitle(o.text, { reply: o.reply, menu: o.menu, at: msg.createdTimestamp, private: privateText(o.text, stackRouter.cfg.stacks) }) : { title: "", private: false };
  // A private (financial) row carries its neutral label as the summary: no owner words stored, no summarizer call.
  const rowFields = row.title ? { title: row.title, ...(row.private ? { summary: row.title } : {}) } : {};
  const known = fmCleaner.d.ledger.get(msg.id);
  if (fmNoTrack.has(msg.id) || fmCleaner.resolve(msg.id)) {
    // Judge-failed (held) or restored: keep the entry and its state; only add a missing title.
    if (!fmNoTrack.has(msg.id)) fmCleaner.setJob(msg.id, jobId);
    if (row.title && known?.kind === "owner-local" && !known.title) fmCleaner.update(msg.id, rowFields);
    return;
  }
  fmCleaner.track({ id: msg.id, kind: "owner-local", channelId: msg.channelId, pairId: msg.id, replyTo: msg.reference?.messageId, jobId, jobState: "queued", ...rowFields });
}
/** FIRSTMATE answer parts of a tracked turn: same pair, due 30 min after the last part. */
function fmAnswerPosted(targetId: string, replyTo: Message | undefined, ids: string[]): void {
  if (!fmCleaner || targetId !== FIRSTMATE_CHANNEL_ID || !replyTo || !ids.length) return;
  // A fast light reply (src/fastroute.ts) answers without a queued job: record its owner message here.
  if (!fmCleaner.d.ledger.get(replyTo.id) && replyTo.channelId === targetId && !fmNoTrack.has(replyTo.id) && replyTo.createdTimestamp >= FM_SINCE && !replyTo.components.length && !isAlert(replyTo.content))
    fmCleaner.track({ id: replyTo.id, kind: "owner-local", channelId: targetId, pairId: replyTo.id, replyTo: replyTo.reference?.messageId });
  const owner = fmCleaner.d.ledger.get(replyTo.id);
  if (!owner || owner.kind !== "owner-local" || owner.state !== "tracked") return;
  const dueAt = Date.now() + CONFIG.fmClean.quickAnswerMs;
  for (const id of ids) fmCleaner.track({ id, kind: "quick-answer", channelId: targetId, pairId: owner.pairId ?? owner.id, dueAt });
  fmCleaner.update(owner.id, { dueAt });
}
/** Card fm-history-sweep-2: a bot system note in FIRSTMATE (src/fmsystem.ts) is copied and deleted when due. */
function fmTrackSystem(msg: Message, buttonsGone = false): void {
  if (!fmCleaner || msg.channelId !== FIRSTMATE_CHANNEL_ID || msg.author.id !== client.user?.id || fmNoTrack.has(msg.id) || msg.createdTimestamp < FM_SINCE) return;
  if ((!buttonsGone && msg.components.length && !inertButtons(buttonIds(msg.components.map((r) => r.toJSON())), false, (id) => id.startsWith("jobroute:") && !pendingJobRoutes.has(id.split(":")[1] ?? ""))) || msg.pinned || isAlert(msg.content) || !systemNoteKind(msg.content)) return;
  if (fmCleaner.d.ledger.get(msg.id)) return;
  fmCleaner.track({ id: msg.id, kind: "system-note", channelId: msg.channelId, pairId: msg.id, dueAt: Date.now() + CONFIG.fmClean.quickAnswerMs });
}
/** Job settled: route notes become due; a turn with no FIRSTMATE answer becomes due 30 min later. */
function fmJobSettled(jobId: number, state: "done" | "failed" | "stopped"): void {
  if (!fmCleaner) return;
  fmCleaner.jobSettled(jobId, state);
  for (const e of fmCleaner.d.ledger.all()) if (e.jobId === jobId && e.kind === "owner-local" && e.state === "tracked" && e.dueAt === undefined) fmCleaner.update(e.id, { dueAt: Date.now() + CONFIG.fmClean.quickAnswerMs });
  void fmCleaner.sweep();
}
/** A routed copy: record the owner message (+ its route note). Incomplete copy = held for good + one alert. */
function fmTrackRouted(msg: Message, s: StackDef, copy: Message, copyUrl: string, check: CopyCheck | undefined, noteId?: string, received = false, copyPartIds?: string[], body?: string): void {
  if (!fmCleaner || msg.channelId !== FIRSTMATE_CHANNEL_ID || !check || msg.createdTimestamp < FM_SINCE) return;
  fmCleaner.track({ id: msg.id, kind: "owner-routed", channelId: msg.channelId, stack: s.name, title: routedTitle(body ?? msg.content, 300), copyUrl, copyId: copy.id, copyOk: check.ok, ...(noteId ? { noteId } : {}), ...(copyPartIds?.length ? { copyPartIds } : {}), replyTo: msg.reference?.messageId, ...(received ? { jobState: "running" as const } : {}), ...(check.ok ? {} : { state: "held" as const, held: check.reason }) });
  if (noteId) fmCleaner.track({ id: noteId, kind: "route-note", channelId: msg.channelId, stack: s.name, copyId: copy.id, copyUrl, ...(received ? { jobState: "done" as const } : {}) });
  if (!check.ok) fmAlert(`Your message stays in FIRSTMATE: its copy is incomplete (${check.reason}). Copy: ${copyUrl}`);
}
/**
 * "↩️ wrong stack" (owner rule 8, G12): owner picks another stack; a waiting job is cancelled, a running new job must
 * be stopped first (❌ Stop), a follow-up to an existing job is never stopped. A new complete copy runs in the chosen
 * stack; ledger, router memory and cards move to it; the old copy is deleted (best-effort; never in FIRSTMATE).
 */
async function fmReroute(i: ButtonInteraction | StringSelectMenuInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) {
    await i.reply({ content: "Only the owner can move this message.", flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  const id = i.customId.slice(i.isButton() ? FM_REROUTE.length : FM_REROUTE_PICK.length);
  const e = fmCleaner?.d.ledger.get(id);
  if (!fmCleaner || !e?.copyId) {
    if (i.isButton()) await clearStaleButtonTap(i, { notice: "I have no record of this copy." });
    else await i.update({ content: "I have no record of this copy.", components: [] }).catch(() => {});
    return;
  }
  if (i.isButton()) {
    const options = stackRouter.cfg.stacks.filter((x) => x.name !== e.stack).slice(0, 25).map((x) => ({ label: x.name.slice(0, 100), value: x.name, emoji: x.emoji || undefined }));
    const menu = new StringSelectMenuBuilder().setCustomId(`${FM_REROUTE_PICK}${id}`).setPlaceholder("Move to which stack?").addOptions(options);
    await i.reply({ content: `↩️ This message is in **${e.stack}**. Pick the right stack:`, components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)], flags: MessageFlags.Ephemeral });
    return;
  }
  const target = stackRouter.stack(i.values[0] ?? "");
  const fm = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
  if (!target || !fm || fm.type !== ChannelType.GuildText) {
    await i.update({ content: "That stack is not available.", components: [] }).catch(() => {});
    return;
  }
  // A follow-up to an existing job has no own jobId: that job is never stopped.
  if (e.jobId !== undefined && queue.status().running.some((j) => j.id === e.jobId)) {
    await i.update({ content: "The job for this message is running. Press ❌ Stop on it first, then ↩️ again.", components: [] }).catch(() => {});
    return;
  }
  await i.update({ content: `↩️ Moving to **${target.name}** …`, components: [] }).catch(() => {});
  const before = e.state;
  if (before === "reroute-pending") {
    await i.followUp({ content: "A move is already running.", flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  if (!fmCleaner.update(id, { state: "reroute-pending" })) return;
  const dir = join(FM_CLEAN_DIR, "files", id);
  const body = existsSync(join(dir, "body.txt")) ? readFileSync(join(dir, "body.txt"), "utf8") : "";
  const files: SourceFile[] = existsSync(dir) ? readdirSync(dir).filter((f) => f !== "body.txt").sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).map((f) => ({ url: `file://${join(dir, f)}`, name: f.replace(/^\d+-/, ""), size: statSync(join(dir, f)).size })) : [];
  let made: Awaited<ReturnType<typeof postCopy>> | undefined;
  let t: ThreadChannel | undefined;
  try {
    t = await stackRouter.thread(fm, target);
    made = await postCopy(t, { header: `${FM_COPY_HEADER} · ↩️ moved from ${e.stack}`, body, files, storeDir: join(FM_CLEAN_DIR, "files", `${id}-r`), components: fmRerouteRow(id) });
  } catch (err) {
    log(`fm-clean: reroute copy failed: ${(err as Error).message}`);
  }
  if (!made || !t || !made.check.ok) {
    fmCleaner.update(id, { state: before });
    await i.followUp({ content: `Move failed (${made?.check.reason ?? "copy not posted"}); nothing changed.`, flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  const oldCopyId = e.copyId;
  const oldCopyUrl = e.copyUrl;
  const oldStack = e.stack;
  const oldCopyPartIds = e.copyPartIds ?? [];
  const oldRouted = stackRouter.routedFor(oldCopyId);
  const routeNoteEntry = fmCleaner.routeNoteFor(id, oldCopyId);
  // Only after the new copy is verified; a job that started meanwhile is never run twice.
  // Guard the whole post-copy commit with a single try/finally so unsuppressNote always runs
  // and reroute-pending never leaks if any step throws before rerouteEntry commits.
  const unsuppressNote = stackRouter.suppressNote(oldCopyId);
  let rerouteCommitted = false;
  let copyUrl = "";
  let noteIdForLog: string | undefined;
  let noteEdited = false;
  try {
    if (e.jobId !== undefined && !cancelQueued(e.jobId) && queue.status().running.some((j) => j.id === e.jobId)) {
      unsuppressNote();
      fmCleaner.update(id, { state: before });
      await made.canonical.edit({ content: "↪️ Not moved: the job started. Press ❌ Stop, then ↩️ again.", components: [] }).catch(() => {});
      await i.followUp({ content: "The job started meanwhile; nothing moved.", flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    if (e.jobId !== undefined) {
      undoJobs.delete(String(e.jobId));
      if (savedJobs.settle(e.jobId)) saveQueue(); // a restart must not run the old job in the wrong stack
    }
    copyUrl = fmLink(t.id, made.canonical.id);
    const foundNote = await findRouteNote({
      inMemory: oldRouted?.note,
      noteId: routeNoteEntry?.id ?? e.noteId,
      ownerId: id,
      botUserId: client.user?.id,
      fetchMessage: (msgId) => fm.messages.fetch(msgId).catch(() => null),
      fetchAfter: async (ownerId) => {
        const col = await fm.messages.fetch({ after: ownerId, limit: 20 }).catch(() => null);
        if (!col) return [];
        return [...col.values()].map((m) => ({
          id: m.id,
          content: m.content,
          authorId: m.author.id,
          replyTo: m.reference?.messageId,
          edit: (opts) => m.edit(opts),
        }));
      },
    });
    noteIdForLog = foundNote.noteId;
    const newPartIds = made.parts.map((m) => m.id);
    noteEdited = await stackRouter.reroute({
      ownerId: id,
      oldCopyId,
      newCopyId: made.canonical.id,
      target,
      fromStack: oldStack,
      sourceUrl: fmLink(e.channelId, id),
      copyUrl,
      note: foundNote.note,
      noteId: foundNote.noteId,
      extraIds: [...newPartIds, ...oldCopyPartIds],
    });
    fmCleaner.rerouteEntry(id, {
      state: before,
      stack: target.name,
      copyUrl,
      copyId: made.canonical.id,
      copyOk: made.check.ok,
      noteId: foundNote.noteId,
      oldCopyId,
      copyPartIds: newPartIds,
    });
    rerouteCommitted = true;
  } finally {
    unsuppressNote();
    if (!rerouteCommitted && fmCleaner.d.ledger.get(id)?.state === "reroute-pending") {
      fmCleaner.update(id, { state: before });
    }
  }
  masterQueue?.schedule(5_000, false);
  for (const c of fmCardsLinking(oldCopyId) ?? []) await fmSetCard(c, copyUrl);
  await deleteOldStackCopy(oldCopyUrl, FIRSTMATE_CHANNEL_ID, {
    fetchChannel: async (chId) => {
      const c = await client.channels.fetch(chId).catch(() => null);
      if (!c || !("messages" in c)) return null;
      return {
        fetchMessage: (msgId) => c.messages.fetch(msgId).catch(() => null),
        fetchAfter: async (msgId) => {
          const col = await c.messages.fetch({ after: msgId, limit: 50 }).catch(() => null);
          if (!col) return [];
          return [...col.values()].map((m) => ({
            bot: m.author.bot && (!client.user || m.author.id === client.user.id),
            replyTo: m.reference?.messageId,
            delete: () => m.delete(),
          }));
        },
      };
    },
  });
  ownerPrompts.updateDestination(id, {
    aliases: made.parts.map((m) => m.id),
    stack: target.name,
    stackEmoji: target.emoji,
    destChannelId: made.canonical.channelId,
    destChannelName: `#${target.name} stack`,
    destUrl: copyUrl,
    cardId: null,
  });
  const attachments = made.parts.flatMap((m) => [...m.attachments.values()].map((a) => ({ name: a.name ?? "file", url: a.url })));
  void handle(own(made.canonical), { authorId: OWNER_ID, text: body, attachments, restored: true, live: true }).catch((err) => log(`fm-clean: reroute handle: ${(err as Error).message}`));
  log(`fm-clean: rerouted ${id} ${oldStack} -> ${target.name} copy=${copyUrl} note=${noteIdForLog ?? "-"} edited=${noteEdited}`);
}

/**
 * Route one new owner message in the FIRSTMATE channel. True: it went to a stack thread (the copy there runs
 * as the owner's turn). False: it stays with FIRSTMATE (general stack, router off, command, reply/menu answer
 * to a non-board FIRSTMATE message). /models overrides do NOT disable routing: stack threads inherit via parentId.
 */
async function routeFirstmate(
  msg: Message,
  text: string,
  attachments: { name: string; url: string }[],
  asOwner: OwnerTurn,
  replyRef: string | undefined,
  parentId: string | null,
): Promise<boolean> {
  if (!canRouteFirstmateMessage({ enabled: stackRouter.cfg.enabled, isGuildText: msg.channel.type === ChannelType.GuildText, asOwner, text })) return false;
  const fromQuestions = Boolean(asOwner?.fromQuestions);
  const routeText = fromQuestions ? stripSyntheticAskHeader(text) : text;
  const askSets: AskRouteMeta[] = [];
  if (fromQuestions) {
    const seenSets = new Set<string>();
    const addSet = (setId: string | undefined) => {
      if (!setId || seenSets.has(setId)) return;
      seenSets.add(setId);
      const s = asks.setById(setId);
      if (s) askSets.push(s);
    };
    addSet(asOwner?.askSetId);
    for (const mid of asOwner?.menuIds ?? []) addSet(asks.setForMessage(mid)?.setId);
    if (replyRef) addSet(asks.setForMessage(replyRef)?.setId);
    // Preserve pre-captured metadata when the set was forgotten before handle() ran (e.g. handleAutoReverse).
    if (asOwner?.askMeta && (!asOwner.askSetId || !asks.setById(asOwner.askSetId))) askSets.push(asOwner.askMeta);
  }
  const askRefs = fromQuestions
    ? collectAskRouteRefs(askSets, [asOwner?.askCardId, ...(asOwner?.askCardIds ?? [])], asOwner?.menuIds ?? [])
    : { itemIds: [], messageIds: [], inheritIds: [], questionTexts: [] };
  // A reply or a menu answer follows the message it answers: its stack if routed, else FIRSTMATE.
  // Replies to the Master Queue board (text or voice), replies naming the Master Queue, and relayed
  // #❓-firstmate-questions turns still route out of FIRSTMATE.
  const ids = [msg.id, replyRef, msg.reference?.messageId, ...askRefs.inheritIds];
  let replyToMasterBoard = false;
  if (replyRef) {
    const ref = (await msg.fetchReference().catch(() => null)) ?? (await msg.channel.messages.fetch(replyRef).catch(() => null));
    if (ref?.reference?.messageId) ids.push(ref.reference.messageId);
    else if (!ref) ids.push(fmCleaner?.resolve(replyRef)?.replyTo); // card fm-clean-channel: the reply target was deleted
    if (ref && isMasterBoard(ref.content)) replyToMasterBoard = true;
  }
  const inherited = stackRouter.inherited(ids);
  const answering = Boolean(replyRef || asOwner?.menuIds?.length);
  const answeringFirstmate = answering && !replyToMasterBoard && !fromQuestions;
  if (shouldKeepReplyInFirstmate({ answering, replyToMasterBoard, inherited, forced: Boolean(forcedStack(routeText, stackRouter.cfg.stacks)), text: routeText, fromQuestions })) return false;
  const refs = responseRefs([replyRef, ...askRefs.messageIds], [text, ...askRefs.questionTexts]);
  const allItemIds = [...new Set([...askRefs.itemIds, ...refs.itemIds])];
  const allMsgIds = [...new Set([...askRefs.messageIds, ...refs.messageIds])];
  const cardRoutes = stackRouter.cardRoutes(allItemIds, allMsgIds, fromQuestions ? `${routeText}\n${askRefs.questionTexts.join("\n")}` : undefined);
  const routerActor = botMachines.spawnRouter(`router:${msg.id}`, {
    input: {
      messageId: msg.id,
      channelId: msg.channelId,
      text: routeText.slice(0, 120),
      isOwner: true,
      isMirrorChannel: true,
      answeringFirstmate,
      hasInheritedStack: Boolean(inherited),
    },
  });
  try {
    routerActor.send({
      type: "MESSAGE_RECEIVED",
      messageId: msg.id,
      channelId: msg.channelId,
      text: routeText.slice(0, 120),
      isOwner: true,
      isMirrorChannel: true,
      answeringFirstmate,
      hasInheritedStack: Boolean(inherited),
    });
    routerActor.send({ type: "PROCEED_TO_OPEN_ANSWER" });
    routerActor.send({ type: "CONTINUE_FAST_CHECK" });
    routerActor.send({ type: "FAST_SKIPPED", reason: "firstmate-stack-router" });
    // Card router-judge-timeout: 🔄 (routing…) is the message's one status reaction while the judge decides; the
    // 1.5 s settle of statusReact keeps it off fast routes, and the queue's ⏳/⚙️ later replace it in order.
    void statusReact.set(msg, ROUTING_EMOJI);
    const d = await stackRouter
      .decide(routeText, { channelId: msg.channelId, parentId, inherited, cardStacks: cardRoutes.stacks, cardAreas: cardRoutes.areas, replyToMasterBoard, fromQuestions })
      .finally(() => void statusReact.set(msg, null));
    const s = stackRouter.stack(d.stack);
    if (d.judgeFailed) await fmJudgeFailed(msg, d.judgeFailed);
    const decidedByJudge = /judge|claude|jev/i.test(d.by);
    if (!s || s.name === GENERAL) {
      routerActor.send({ type: "RULE_NO_MATCH" });
      routerActor.send({ type: "FINANCIAL_PASS" });
      routerActor.send({ type: "OPEN_JOB_NO_MATCH" });
      routerActor.send({ type: "CLAUDE_JUDGE_UNCERTAIN", confidence: d.confidence, reason: d.detail });
      routerActor.send({ type: "JEV_JUDGE_UNCERTAIN", confidence: d.confidence, reason: d.detail });
      routerActor.send({ type: "FALLBACK_TO_FIRSTMATE" });
      routerActor.send({ type: "DISPATCH_OK" });
      stackRouter.remember([msg.id], GENERAL);
      return false;
    }
    const body = forcedStack(text, stackRouter.cfg.stacks)?.rest || text;
    if (replyRef) {
      // A reply is in the same channel; after a voice swap `msg` (the posted transcript) has no reference.
      const q = quoteReplyBlock(await fetchQuoted(msg.reference?.channelId ?? msg.channelId, replyRef));
      if (q) routedQuotes.set(msg.id, q);
      if (routedQuotes.size > 200) routedQuotes.delete(routedQuotes.keys().next().value!);
    }
    // Owner 2026-10-30 (card discord-stack-route-existing): a follow-up to an open job of this stack goes to that job's channel.
    const jm = await matchOpenJob(s.name, routeText, fromQuestions ? cardRoutes.cardIds : undefined);
    if (jm.kind !== "none") log(`router: ${s.name} job match ${jm.kind} ${jm.job.id} (${jm.by})`);
    if (jm.kind === "match") {
      routerActor.send({ type: "RULE_NO_MATCH" });
      routerActor.send({ type: "FINANCIAL_PASS" });
      routerActor.send({ type: "OPEN_JOB_MATCHED", jobChannelId: jm.job.channelId, stack: s.name });
      const ok = await forwardToJob(msg, s, jm.job, jm.by, body, attachments, asOwner, replyRef);
      if (ok) {
        routerActor.send({ type: "DISPATCH_OK" });
        return true;
      }
    } else if (jm.kind === "unsure" && !fromQuestions) {
      routerActor.send({ type: "RULE_NO_MATCH" });
      routerActor.send({ type: "FINANCIAL_PASS" });
      routerActor.send({ type: "OPEN_JOB_MATCHED", jobChannelId: jm.job.channelId, stack: s.name });
      const ok = await askJobRoute(msg, s, d, jm.job, body, attachments, asOwner, replyRef);
      if (ok) {
        routerActor.send({ type: "DISPATCH_OK" });
        return true;
      }
    } else if (decidedByJudge) {
      routerActor.send({ type: "RULE_NO_MATCH" });
      routerActor.send({ type: "FINANCIAL_PASS" });
      routerActor.send({ type: "OPEN_JOB_NO_MATCH" });
      if (/jev/i.test(d.by)) {
        routerActor.send({ type: "CLAUDE_JUDGE_UNCERTAIN", confidence: d.confidence });
        routerActor.send({ type: "JEV_JUDGE_CONFIDENT", stack: s.name, confidence: d.confidence });
      } else {
        routerActor.send({ type: "CLAUDE_JUDGE_CONFIDENT", stack: s.name, confidence: d.confidence });
      }
    } else {
      routerActor.send({ type: "RULE_MATCHED", stack: s.name });
    }
    const forwarded = await forwardToStack(msg, s, d, body, attachments, asOwner, replyRef);
    routerActor.send(forwarded ? { type: "DISPATCH_OK" } : { type: "DISPATCH_ERROR", error: "forwardToStack returned false" });
    return forwarded;
  } catch (err) {
    routerActor.send({ type: "DISPATCH_ERROR", error: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    routerActor.stop();
  }
}

type OwnerTurn = { authorId: string; fromVoice?: boolean; fromQuestions?: boolean; fromMasterQueue?: boolean; askSetId?: string; askCardId?: string; askCardIds?: string[]; askMeta?: AskRouteMeta; noMarkQueued?: boolean; restored?: boolean; auto?: boolean; menuIds?: string[]; restarts?: number; callState?: CallState } | undefined;

/**
 * A live call turn moves to a copy (stack thread, job): the copy's run speaks for it and ends the turn (owner live
 * test 2026-11-11: the copy lost the call state, so its light answer was only posted as text and the "One moment"
 * hold music of the original played on for minutes).
 */
function handOverCall(asOwner: OwnerTurn): { callState?: CallState } {
  const call = asOwner?.fromVoice && !asOwner.restored ? asOwner.callState : undefined;
  // Review: a forward after a job menu click comes minutes later; that turn already ended ("One moment." + hold).
  if (!call || call.ended) return {};
  call.forwarded = true;
  return { callState: call };
}

/** The old path: the message copy goes to the stack thread and runs there as a new side job. */
async function forwardToStack(msg: Message, s: StackDef, d: RouteDecision, body: string, attachments: { name: string; url: string }[], asOwner: OwnerTurn, replyRef: string | undefined): Promise<boolean> {
  if (msg.channel.type !== ChannelType.GuildText) return false;
  let copy: Message;
  // Card fm-clean-channel: a complete copy (all text, files re-uploaded) so the FIRSTMATE original can be deleted.
  let made: Awaited<ReturnType<typeof postCopy>> | undefined;
  const complete = fmCleaner && msg.channelId === FIRSTMATE_CHANNEL_ID
    ? async (t: ThreadChannel) => {
        made = await postCopy(t, { header: FM_COPY_HEADER, body, files: fmFiles(msg), extras: fmExtras(msg), storeDir: join(FM_CLEAN_DIR, "files", msg.id), components: fmRerouteRow(msg.id) });
        stackRouter.remember(made.parts.map((m) => m.id), s.name);
        return made.canonical;
      }
    : undefined;
  try {
    copy = own(await stackRouter.forward(msg, msg.channel, s, d, body, complete));
  } catch (e) {
    log(`router: forward to ${s.name} failed, FIRSTMATE keeps it: ${(e as Error).message}`);
    return false;
  }
  ownerPrompts.updateDestination(msg.id, {
    aliases: made ? made.parts.map((m) => m.id) : [copy.id],
    stack: s.name,
    stackEmoji: s.emoji,
    destChannelId: copy.channelId,
    destChannelName: `#${s.name} stack`,
    destUrl: copy.url,
  });
  maybeSummarizeOwnerPrompt(msg.id);
  if (made) {
    fmTrackRouted(msg, s, copy, fmLink(copy.channelId, copy.id), made.check, stackRouter.routedFor(copy.id)?.note?.id, false, made.parts.map((m) => m.id), body);
    // The job reads the copy's files (the original's go with it).
    const copied = made.parts.flatMap((m) => [...m.attachments.values()].map((a) => ({ name: a.name ?? "file", url: a.url })));
    if (copied.length) attachments = copied;
  }
  void msg.react("🧭").catch(() => {});
  if (!asOwner?.noMarkQueued) await markQueued(responseRefs(asOwner ? [msg.id, ...(asOwner.menuIds ?? [])] : [msg.id, replyRef], asOwner?.menuIds ? [] : [body]), { log, expand: true });
  const call = handOverCall(asOwner);
  void handle(copy, { authorId: asOwner?.authorId ?? speakerId(msg.id, msg.author.id, relayAuthors), text: body, quote: routedQuotes.get(msg.id), fromVoice: asOwner?.fromVoice, attachments, restored: true, live: !asOwner?.restored, ...(asOwner?.auto ? { auto: true } : {}), restarts: asOwner?.restarts, ...call })
    .catch((e) => log(`router: stack ${s.name} handle: ${(e as Error).message}`))
    .finally(() => call.callState?.end());
  if (!asOwner?.auto) lastOwnerChannelId = msg.channelId; // spoken turns keep going to FIRSTMATE (the router), not the stack thread
  return true;
}

/** Open jobs of a stack: cards with a mapped pane channel (src/jobmatch.ts). Never throws. */
async function matchOpenJob(stack: string, text: string, exactCardIds?: string[]): Promise<JobMatch> {
  try {
    const cards = readCards(ITEMS_FILE) ?? [];
    const chFor = (t: string) => {
      const id = mirror.byJob(t)?.channelId;
      return id && id !== FIRSTMATE_CHANNEL_ID ? id : undefined;
    };
    const st = stackRouter.stack(stack);
    if (exactCardIds?.length) {
      const otherStackAreas = stackRouter.cfg.stacks
        .filter((x) => x.name.toLowerCase() !== stack.toLowerCase())
        .flatMap((x) => x.areas);
      const exact = matchExactCardJob(cards, exactCardIds, chFor, { stack, areas: st?.areas, otherStackAreas });
      return exact ? { kind: "match", job: exact, by: "card id" } : { kind: "none", by: "card has no open job" };
    }
    const jobs = openJobs(cards, stack, chFor);
    return await matchJob(text, jobs, jobJudge, 0.8, 4000, [stack, ...(st?.keywords ?? [])]);
  } catch (e) {
    log(`router: job match failed: ${(e as Error).message}`);
    return { kind: "none", by: "error" };
  }
}
const jobJudge = jevJobJudge({
  fetchFn: judgeFetch,
  keyFn: openRouterKey,
});

/** Post the message in the job's channel and run it there (same path as typing in that channel). */
async function forwardToJob(msg: Message, s: StackDef, job: OpenJob, by: string, body: string, attachments: { name: string; url: string }[], asOwner: OwnerTurn, replyRef: string | undefined): Promise<boolean> {
  const ch = await client.channels.fetch(job.channelId).catch(() => null);
  if (!ch?.isSendable()) return false;
  let copy: Message;
  // Card fm-clean-channel: complete copies; the stack-thread copy is canonical (job channels are purged after 7 idle days).
  const clean = Boolean(fmCleaner && msg.channelId === FIRSTMATE_CHANNEL_ID);
  let made: Awaited<ReturnType<typeof postCopy>> | undefined;
  try {
    if (clean) {
      made = await postCopy(ch, { header: FM_COPY_HEADER, body, files: fmFiles(msg), extras: fmExtras(msg), storeDir: join(FM_CLEAN_DIR, "files", msg.id) });
      copy = own(made.canonical);
    } else copy = own(await ch.send({ content: `📨 **From FIRSTMATE** · [source](<${msg.url}>)\n${(body.length > 1800 ? `${body.slice(0, 1800)}…` : body) || "(attachment)"}`, ...QUIET }));
  } catch (e) {
    log(`router: forward to job ${job.id} failed: ${(e as Error).message}`);
    return false;
  }
  const note = await msg.reply({ content: `→ ${s.emoji} ${s.name} · existing job \`${job.id}\` (${by}): ${channelMention(job.channelId)}`, ...QUIET }).catch(() => null);
  let canonical: { copy: Message; check: CopyCheck; parts: Message[] } | undefined;
  if (msg.channel.type === ChannelType.GuildText) {
    const t = await stackRouter.thread(msg.channel, s).catch(() => null);
    if (clean && t) {
      const header = `${FM_COPY_HEADER} · follow-up → existing job \`${job.id}\`: ${channelMention(job.channelId)}`;
      const r = await postCopy(t, { header, body, files: fmFiles(msg), extras: fmExtras(msg), storeDir: join(FM_CLEAN_DIR, "files", msg.id), components: fmRerouteRow(msg.id) }).catch((e: Error) => (log(`fm-clean: stack copy: ${e.message}`), undefined));
      if (r) canonical = { copy: r.canonical, check: r.check, parts: r.parts };
    } else await t?.send({ content: `📨 [Follow-up](<${msg.url}>) → existing job \`${job.id}\`: ${channelMention(job.channelId)}`, ...QUIET }).catch(() => {});
  }
  stackRouter.remember([msg.id, note?.id, copy.id, ...(canonical?.parts.map((m) => m.id) ?? [])], s.name);
  ownerPrompts.updateDestination(msg.id, {
    aliases: [copy.id, ...(made?.parts.map((m) => m.id) ?? []), ...(canonical?.parts.map((m) => m.id) ?? [])],
    stack: s.name,
    stackEmoji: s.emoji,
    destChannelId: job.channelId,
    destChannelName: promptChannelName(job.channelId),
    destUrl: copy.url,
    cardId: job.id,
    forcePrivate: Boolean(job.trading || isTradingChannel(job.channelId, [promptChannelName(job.channelId)])),
  });
  maybeSummarizeOwnerPrompt(msg.id);
  if (made && canonical) {
    const check: CopyCheck = !made.check.ok ? made.check : canonical.check;
    fmTrackRouted(msg, s, canonical.copy, fmLink(canonical.copy.channelId, canonical.copy.id), check, note?.id, true, canonical.parts.map((m) => m.id), body);
    const copied = made.parts.flatMap((m) => [...m.attachments.values()].map((a) => ({ name: a.name ?? "file", url: a.url })));
    if (copied.length) attachments = copied;
  }
  void msg.react("🧭").catch(() => {});
  if (!asOwner?.noMarkQueued) await markQueued(responseRefs(asOwner ? [msg.id, ...(asOwner.menuIds ?? [])] : [msg.id, replyRef], asOwner?.menuIds ? [] : [body]), { log, expand: true });
  const call = handOverCall(asOwner);
  void handle(copy, { authorId: asOwner?.authorId ?? speakerId(msg.id, msg.author.id, relayAuthors), text: body, quote: routedQuotes.get(msg.id), fromVoice: asOwner?.fromVoice, attachments, restored: true, live: !asOwner?.restored, ...(asOwner?.auto ? { auto: true } : {}), restarts: asOwner?.restarts, ...call })
    .catch((e) => log(`router: job ${job.id} handle: ${(e as Error).message}`))
    .finally(() => call.callState?.end());
  if (!asOwner?.auto) lastOwnerChannelId = msg.channelId;
  return true;
}

type PendingJobRoute = { msg: Message; s: StackDef; d: RouteDecision; job: OpenJob; body: string; attachments: { name: string; url: string }[]; asOwner: OwnerTurn; replyRef: string | undefined; at: number };
const pendingJobRoutes = new Map<string, PendingJobRoute>();

/**
 * Unsure: one menu under the owner's message (existing job / new job). A weak stack route (d.alternatives, card
 * router-misfile-unsure-match) shows why it picked this stack and adds one button per other evidenced stack.
 */
async function askJobRoute(msg: Message, s: StackDef, d: RouteDecision, job: OpenJob, body: string, attachments: { name: string; url: string }[], asOwner: OwnerTurn, replyRef: string | undefined): Promise<boolean> {
  for (const [k, v] of pendingJobRoutes) if (Date.now() - v.at > 24 * 3600_000) pendingJobRoutes.delete(k);
  // Discord customIds are at most 100 characters; the stack emoji goes into the label (a free-form catalog string
  // that setEmoji could reject, which would drop the whole menu).
  const alts = (d.alternatives ?? [])
    .map((n) => stackRouter.stack(n))
    .filter((x): x is StackDef => Boolean(x) && x!.name !== s.name && jobRouteId(msg.id, `stack:${x!.name}`).length <= 100);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(jobRouteId(msg.id, "job")).setLabel(`Existing job: ${job.title}`.slice(0, 80)).setEmoji("📨").setStyle(alts.length ? ButtonStyle.Secondary : ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(jobRouteId(msg.id, "new")).setLabel(`New ${s.name} job`.slice(0, 80)).setEmoji("🆕").setStyle(ButtonStyle.Secondary),
    ...alts.map((a) => new ButtonBuilder().setCustomId(jobRouteId(msg.id, `stack:${a.name}`)).setLabel(`${a.emoji} ${a.name} stack instead`.slice(0, 80)).setStyle(ButtonStyle.Secondary)),
  );
  const why = alts.length ? ` (routed by ${d.detail}; also ${alts.map((a) => `${a.emoji} ${a.name}`).join(", ")})` : "";
  const sent = await msg.reply({ content: `${s.emoji} ${s.name}${why}: is this a follow-up to \`${job.id}\` (${channelMention(job.channelId)}) or a new job?`, components: [row], ...NO_PINGS }).catch(() => null);
  if (!sent) return false;
  pendingJobRoutes.set(msg.id, { msg, s, d, job, body, attachments, asOwner, replyRef, at: Date.now() });
  return true;
}

async function handleJobRouteButton(i: ButtonInteraction): Promise<void> {
  if (!jobRouteClickAllowed(i.user.id, OWNER_ID, i.message.author.id, client.user?.id)) {
    await i.reply({ content: "Only the owner can pick where this message goes.", flags: MessageFlags.Ephemeral });
    return;
  }
  const pick = parseJobRouteId(i.customId);
  const p = pick && pendingJobRoutes.get(pick.msgId);
  if (!pick || !p) {
    await clearStaleButtonTap(i, {
      notice: "This menu expired (bot restart). Send the message again.",
      line: "-# ⌛ Expired (bot restart).",
    });
    fmTrackSystem(i.message, true);
    return;
  }
  pendingJobRoutes.delete(pick.msgId);
  const alt = pick.pick === "stack" ? stackRouter.stack(pick.stack) : undefined;
  const gone = pick.pick === "stack" && !alt ? ` (stack ${pick.stack} is gone: new ${p.s.name} job)` : "";
  const chosen = pick.pick === "job" ? `existing job \`${p.job.id}\`` : alt ? `${alt.emoji} ${alt.name} stack` : `new job${gone}`;
  await i.update({ content: `${i.message.content}\n\n✅ ${chosen}`.slice(0, 2000), components: [] });
  fmTrackSystem(i.message, true); // the follow-up menu is answered: its buttons are gone
  if (alt) {
    // The owner's stack pick: a clear follow-up to an open job there still goes to that job; otherwise a new job.
    const jm = await matchOpenJob(alt.name, p.body);
    if (jm.kind === "match" && (await forwardToJob(p.msg, alt, jm.job, `owner pick ${alt.name}, ${jm.by}`, p.body, p.attachments, p.asOwner, p.replyRef))) return;
    await forwardToStack(p.msg, alt, { stack: alt.name, by: "forced", confidence: 1, detail: "owner pick in the job menu" }, p.body, p.attachments, p.asOwner, p.replyRef);
    return;
  }
  const ok = pick.pick === "job" && (await forwardToJob(p.msg, p.s, p.job, "owner pick", p.body, p.attachments, p.asOwner, p.replyRef));
  if (!ok) await forwardToStack(p.msg, p.s, p.d, p.body, p.attachments, p.asOwner, p.replyRef);
}
client.once(Events.ClientReady, () => {
  ownerPrompts.flush();
  if (fmCleaner) {
    // Card fm-clean-channel: finish pending deletes from before the restart, then sweep every sweepMs.
    log(`fm-clean: ${CONFIG.fmClean.enabled ? "on" : "off (deletes stopped)"}; ledger ${fmCleaner.d.ledger.all().length} entries`);
    const tick = () => void fmCleaner.sweep().catch((e) => log(`fm-clean: sweep: ${(e as Error).message}`));
    // The first sweep waits until restoreQueue has re-queued saved jobs (their messages must not go first).
    const start = setInterval(() => {
      if (savedJobs.toRestore().length) return;
      clearInterval(start);
      tick();
      setInterval(tick, CONFIG.fmClean.sweepMs);
    }, 15_000);
    // Owner 2026-11-14 (msg 1450000000767557632): routed rows show the owner's text; routes recorded before the
    // title field get it once from their copy (header line dropped).
    void (async () => {
      let filled = 0;
      for (const e of routedNeedingTitle(fmCleaner.d.ledger.all())) {
        const [, ch, id] = /\/channels\/\d+\/(\d+)\/(\d+)/.exec(e.copyUrl!) ?? [];
        if (!ch || !id) continue;
        const c = await client.channels.fetch(ch).catch(() => null);
        const m = c?.isTextBased() ? await c.messages.fetch(id).catch(() => null) : null;
        const title = m ? routedTitle(m.content.split("\n").slice(1).join("\n")) : "";
        if (title && fmCleaner.update(e.id, { title })) filled++;
      }
      // Card mq-all-owner-prompts-log: seed empty owner-prompts store from historical fmCleaner rows & flush initial prompts.json.
      const seeded = ownerPrompts.seedFromFmCleaner(fmCleaner.d.ledger.all(), (ch, id) => fmLink(ch, id));
      ownerPrompts.flush();
      for (const e of ownerPrompts.recent(5)) {
        if (!e.private && !e.noSummarize && e.origin !== "auth-drops" && !e.summary && e.title && e.text.length > 30) {
          if (await summarizeOwnerPrompt(e.id, e.text)) filled++;
        }
      }
      log(`fm-clean: routed titles filled ${filled} (owner-prompts seeded ${seeded}, total ${ownerPrompts.size})`);
      if (filled || seeded) masterQueue?.schedule(5_000, false);
    })().catch((err) => log(`fm-clean: routed titles: ${(err as Error).message}`));
    // Card orphan-pr-omp-discord-bot-267: repair historical stale FIRSTMATE route-notes whose owner moved stacks.
    void reconcileStaleRouteNotes({
      cleaner: fmCleaner,
      stackRouter,
      botUserId: client.user?.id,
      fetchMessage: async (channelId, messageId) => {
        const ch = await client.channels.fetch(channelId).catch(() => null);
        if (!ch?.isTextBased()) return null;
        const m = await ch.messages.fetch(messageId).catch(() => null);
        if (!m) return null;
        return {
          id: m.id,
          authorId: m.author.id,
          replyTo: m.reference?.messageId,
          edit: (opts) => m.edit(opts),
        };
      },
      log,
    })
      .then((res) => {
        if (res.checked) log(`fm-clean: reconciled stale route-notes checked=${res.checked} repaired=${res.repaired} skipped=${res.skipped} failed=${res.failed}`);
      })
      .catch((err) => log(`fm-clean: reconcile stale route-notes: ${(err as Error).message}`));
  }
  if (masterQueue) {
    log(`master queue board: channel ${masterQueueChannelId || "(creating on first sync)"}`);
    masterQueue.start();
  }
  void finishedJobsChannel.resolve().then((id) => {
    if (id) log(`finished jobs channel: ${id}`);
  });
  if (needsYou) {
    log(`needs-you board: channel ${NEEDS_YOU_CHANNEL_ID}`);
    needsYou.start();
  }
  setTimeout(() => {
    for (const id of collectChannelGuideTargets(coreChannelIds(), stackRouter.tracker.threads, stackRouter.cfg.stacks)) {
      seenGuideTargets.add(id);
    }
    void channelGuide.syncAll().then((res) => {
      log(`channel-guide initial sync: ${JSON.stringify(res)}`);
    });
  }, 12_000).unref();
  // Owner alert pause: the boards show the 🔕 line; the pause end posts one digest of the held alerts.
  // Held alerts but no pause (it ended while the bot was down): start as "paused", so the first check posts the digest.
  pauseUntil = readPause()?.until ?? (existsSync(HELD_FILE) ? 1 : 0);
  setInterval(() => void checkAlertPause(), 30_000);
});
let pauseUntil = 0;
let pauseChecking = false;
async function checkAlertPause(): Promise<void> {
  if (pauseChecking) return;
  pauseChecking = true;
  try {
    const t = pauseTransition(pauseUntil);
    pauseUntil = t.until;
    if (!t.event) return;
    log(`alert pause: ${t.event}${t.until ? ` until ${new Date(t.until).toISOString()}` : ""}`);
    masterQueue?.schedule(0, true);
    needsYou?.schedule(0, true);
    if (t.event !== "resumed") return;
    const ch = await privateChannel(DEV_CHANNEL_ID);
    // pauseUntil = 1: "still paused" for the next check, so the digest is tried again (it is never dropped).
    if (!ch) return void ((pauseUntil = 1), log("alert pause: #omp-alerts unavailable; digest retried in 30 s"));
    const { held, saved } = takeHeld();
    // Held texts never went through prepareOutbound: redact them like every other post.
    const clean = held.map((h) => ({ ...h, text: redactKnownSecrets(redact(h.text).text).text }));
    try {
      await ch.send({ content: resumeDigest(clean, saved), ...NO_PINGS });
    } catch (e) {
      if (saved) restoreHeld(saved);
      pauseUntil = 1;
      throw e;
    }
  } catch (e) {
    log(`alert pause check: ${(e as Error).message}`);
  } finally {
    pauseChecking = false;
  }
}
/** `/alerts` (owner alert pause switch). The state change itself is picked up by checkAlertPause. */
function alertsCommand(action: string, reason: string): string {
  if (action === "status") {
    const p = readPause();
    return p ? pauseLine(p) : "🔔 Owner alerts are on.";
  }
  if (action === "resume") {
    const was = clearPause();
    void checkAlertPause();
    return was ? "🔔 Owner alerts resumed. The held alerts follow in #omp-alerts as one message." : "🔔 Owner alerts were not paused.";
  }
  const ms = parseDuration(action);
  if (!ms) return `⚠️ Unknown action "${action}".`;
  const p = setPause(ms, reason, "discord:/alerts");
  void checkAlertPause();
  return `${pauseLine(p)}\nNew #omp-alerts posts are held and sent as one digest when the pause ends. Sign-in and password waits still notify.`;
}
/**
 * Owner 2026-10-25 (card answered-clears-needs): the instant the owner answers a menu, any way, it leaves the
 * Needs-you lists: the ask set is marked answered (boards hide it) and its linked cards move to partial
 * "📨 answered HH:MM; working" (markQueued), even when the work is not done.
 */
const answerLogged = new Set<string>();
/** customId "ask:<set>:<qi>" -> set id, for a partly answered set. */
function closeRepeatsOfQid(customId: string): void {
  const m = customId.slice(ASK_PREFIX.length).match(/^([a-z0-9]+):/);
  if (m) closeRepeatsOf(m[1]!);
}
/** Card mq-links-uniform-and-stats-audit (2026-12-09): drop stale owner-step cache and refresh Master Queue + Needs-you steps immediately. */
function onOwnerStepChanged(): void {
  invalidateOwnerStepCache();
  masterQueue?.schedule(0, true);
  needsYou?.schedule(0, true);
}
/** Owner 2026-11-10: an answer to one menu also answers every open repeat of the same question. */
function closeRepeatsOf(setId: string): void {
  const r = asks.answerRepeats(setId);
  for (const c of r.closed) {
    answerLogged.add(c.setId);
    log(`ask ${c.setId}: closed as a repeat of ${setId}`);
    void editCopyMenus(c);
  }
  for (const f of r.filled) {
    log(`ask ${f.setId}: repeat question(s) answered from ${setId}`);
    const mids = filledRepeatMessageIds(f);
    if (mids.length) void editCopyMenuIds(f.channelId, mids);
  }
  // Card mq-links-uniform-and-stats-audit (owner 2026-12-09): immediately close older superseded menus (same-channel
  // retries and cross-channel copies) instead of waiting for the 60 s Needs-you audit.
  const openNow = asks.openSets();
  if (openNow.length) {
    const closedNow = readAskSets(ASKS_FILE, true);
    const sup = supersededSets(openNow, [...openNow, ...closedNow], readItems(ITEMS_FILE) ?? []);
    if (sup.size) void closeStaleMenus([...sup], "answered");
  }
  onOwnerStepChanged();
  if (r.closed.length) setTimeout(() => void deleteStalePointers(), 1_500);
}
async function editCopyMenuIds(channelId: string, messageIds: string[], note = "✅ Answered in the other copy of this question."): Promise<void> {
  const ch = await client.channels.fetch(channelId).catch(() => null);
  if (!ch || !("messages" in ch)) return;
  for (const id of messageIds) {
    const m = await ch.messages.fetch(id).catch(() => null);
    if (!m || !hasLiveButtons(m)) continue;
    const upd = pickedUpdate(m.content, note);
    await editReopening(
      ch.isThread() ? ch : {},
      async () => {
        await m.edit({ content: upd.content, components: [] });
        await sendPickedExtras(m, upd);
      },
      (msg) => log(`ask copy edit: ${msg}`),
    );
  }
}
async function sendPickedExtras(msg: Message, upd: { extra?: string; extras?: string[] }): Promise<void> {
  const chunks = upd.extras ?? (upd.extra ? [upd.extra] : []);
  for (const chunk of chunks) await msg.reply({ content: chunk, ...QUIET }).catch(() => undefined);
}
async function editCopyMenus(c: { channelId: string; messageIds?: Record<string, string> }, note = "✅ Answered in the other copy of this question."): Promise<void> {
  await editCopyMenuIds(c.channelId, Object.values(c.messageIds ?? {}), note);
}
/**
 * Card delete-answered-pointers (owner 2026-11-05,
 * https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000465567744): delete the recorded
 * pointer messages ("❓ Open question in", "⏳ Still waiting") of every set that is answered or closed. Bot's own
 * messages only. Runs after each answer and every minute (covers button picks, typed replies, copies, cancel, sweep).
 */
let pointerRun: Promise<void> | null = null;
/** A menu message id is stale for pointers when its set is answered/closed, or no set owns it any more. */
const menuStale = (mid: string): boolean => { const o = asks.setForMessage(mid); return o ? asks.pointerStale(o.setId) : true; };
/** A real pointer line: bot-authored, one line, embeds suppressed (as sendQuestions posts them), pointer shape. */
function pointerOf(m: Message): string[] | null {
  if (m.author.id !== client.user?.id || m.content.includes("\n") || !m.flags.has(MessageFlags.SuppressEmbeds)) return null;
  return pointerTargets(m.content);
}
/**
 * Delete one recorded pointer when every menu it links is stale. "done" = forget it for this set (deleted, gone,
 * not a pointer, or another set still waits on it and will delete it later); "retry" = try again next pass.
 */
function pointerResolutionForTargets(targets: string[]): PointerResolution {
  return targets.some((mid) => {
    const o = asks.setForMessage(mid);
    return (o ? asks.pointerResolution(o.setId) : "closed") === "answered";
  }) ? "answered" : "closed";
}
async function deletePointer(p: AskPointer, setId: string): Promise<"done" | "retry"> {
  if (p.channelId === FIRSTMATE_CHANNEL_ID && (voicechat.ownerInCall || voicechat.active)) return "retry"; // card fm-clean-channel G8
  const ch = await privateChannel(p.channelId).catch(() => null);
  if (!ch || !("messages" in ch)) return "retry"; // not reachable now
  const GONE = new Set([10003, 10008, 50001, 50013]); // unknown channel/message, missing access/permissions
  const msg = await ch.messages.fetch(p.messageId).catch((e: { code?: number }) => (GONE.has(e?.code ?? 0) ? "gone" : null));
  if (msg === "gone") return "done";
  if (!msg) return "retry";
  const t = pointerOf(msg);
  if (!t || !pointerIsStale(t, menuStale)) return "done"; // never touch another author's or a still-needed message
  if (p.channelId === FIRSTMATE_CHANNEL_ID) {
    const res = pointerResolutionForTargets(t);
    const resolved = formatResolvedPointer(msg.content, res);
    if (!resolved || resolved === msg.content) return "done";
    return msg.edit({ content: resolved, flags: MessageFlags.SuppressEmbeds, allowedMentions: { parse: [] } }).then(
      () => (log(`ask ${setId}: marked FIRSTMATE pointer ${p.messageId} as ${res}`), "done" as const),
      (e: { code?: number; message?: string }) => (GONE.has(e?.code ?? 0) ? "done" : (log(`pointer ${p.messageId}: edit failed: ${e.message}`), "retry")),
    );
  }
  return msg.delete().then(
    () => (log(`ask ${setId}: deleted pointer ${p.channelId}/${p.messageId}`), "done" as const),
    (e: { code?: number; message?: string }) => (GONE.has(e?.code ?? 0) ? "done" : (log(`pointer ${p.messageId}: delete failed: ${e.message}`), "retry")),
  );
}
function deleteStalePointers(): Promise<void> {
  if (pointerRun || !client.isReady()) return pointerRun ?? Promise.resolve();
  pointerRun = (async () => {
    for (const { setId, pointers } of asks.stalePointers()) {
      const gone: string[] = [];
      for (const p of pointers) if ((await deletePointer(p, setId)) === "done") gone.push(p.messageId);
      if (gone.length) asks.dropPointers(setId, gone);
    }
  })().finally(() => { pointerRun = null; });
  return pointerRun;
}

/**
 * Card delete-answered-pointers: scan bot messages for pointer lines whose menus are all answered/closed/unknown
 * (pointers posted before ids were recorded). Channels: FIRSTMATE and every channel with an ask set. Dry run lists.
 */
async function sweepPointerMessages(apply: boolean, perChannel = 500): Promise<{ scanned: number; stale: { channelId: string; messageId: string; content: string }[]; deleted: number; edited: number; alertsEdited: number }> {
  const out = { scanned: 0, stale: [] as { channelId: string; messageId: string; content: string }[], deleted: 0, edited: 0, alertsEdited: 0 };
  if (!client.isReady()) return out;
  const ids = new Set([FIRSTMATE_CHANNEL_ID, ...asks.channelIds()].filter(Boolean));
  for (const id of ids) {
    const ch = await privateChannel(id).catch(() => null);
    if (!ch || !("messages" in ch)) continue;
    let before: string | undefined;
    for (let n = 0; n < perChannel; ) {
      const page = await ch.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
      if (!page?.size) break;
      for (const m of page.values()) {
        n++;
        out.scanned++;
        const t = pointerOf(m);
        if (!t || !pointerIsStale(t, menuStale)) continue;
        out.stale.push({ channelId: id, messageId: m.id, content: m.content.slice(0, 160) });
        if (!apply) continue;
        if (id === FIRSTMATE_CHANNEL_ID) {
          const resolved = formatResolvedPointer(m.content, pointerResolutionForTargets(t));
          if (resolved && resolved !== m.content && (await m.edit({ content: resolved, flags: MessageFlags.SuppressEmbeds, allowedMentions: { parse: [] } }).then(() => true, () => false))) out.edited++;
        } else if (await m.delete().then(() => true, () => false)) {
          out.deleted++;
        }
      }
      before = page.last()?.id;
      if (page.size < 100) break;
    }
  }
  if (needsYou) {
    const a = await needsYou.sweepResolvedAlerts(apply, Math.min(perChannel, 100)).catch(() => ({ scanned: 0, stale: 0, edited: 0 }));
    out.alertsEdited = a.edited;
  }
  // Card fm-ask-close-and-stale-host: the sweep runs in the background (POST /asks/pointers/sweep answers at once), so
  // the bot logs every result, dry runs included.
  log(apply
    ? `pointer sweep: ${out.edited} edited (FIRSTMATE), ${out.deleted} deleted, ${out.alertsEdited} alert(s) edited of ${out.stale.length} stale pointer(s), ${out.scanned} scanned`
    : `pointer sweep (dry run): ${out.stale.length} stale pointer(s), ${out.scanned} scanned`);
  return out;
}

function noteMenuAnswer(messageIds: (string | undefined)[], via: AnswerVia, text?: string): void {
  const reanswered: string[] = [];
  const marked = asks.markAnswered(messageIds, via, Date.now(), text, reanswered);
  // One answer per set (card voice-answer-closes-menu): the bot's own turn for the same answer is not logged again.
  const ids = marked.filter((id) => !answerLogged.has(id));
  // Card ux-answer-moves-card: a set logged on an ask-back that now got its real answer still moves its cards.
  const again = reanswered.filter((id) => answerLogged.has(id));
  if (!ids.length && !again.length) return;
  for (const id of ids) answerLogged.add(id);
  if (again.length) log(`ask: owner answered after asking back (${via}) ${again.join(", ")}`);
  if (ids.length) log(`ask: owner answered (${via}) ${ids.join(", ")}`);
  // Copies of the same ask in other channels close with it.
  const copies = ids.flatMap((id) => asks.closeCopies(id));
  for (const id of [...ids, ...again]) closeRepeatsOf(id);
  for (const c of copies) {
    answerLogged.add(c.setId);
    log(`ask ${c.setId}: closed as a copy of ${ids.join(", ")}`);
    void editCopyMenus(c);
  }
  const menuIds = [...ids, ...again, ...copies.map((c) => c.setId)].flatMap((id) => Object.values(asks.openSets().find((s) => s.setId === id)?.messageIds ?? asks.closedSet(id)?.messageIds ?? {}));
  // Card answered-menu-clears-block: a card blocked on this menu (q) gets the short answer and loses q.
  const answers = answeredMenuIds(ASKS_FILE);
  const askedBack = text !== undefined && leavesOpen(text);
  if (text?.trim() && !askedBack) for (const id of menuIds) if (!answers.get(id)) answers.set(id, text.trim());
  void markQueued(responseRefs(menuIds, []), { log, expand: true, answers, askedBack });
  setTimeout(() => void deleteStalePointers(), 1_500); // card delete-answered-pointers
  onOwnerStepChanged();
}
async function noteOwnerAnswer(msg: Message, asOwner: { restored?: boolean; menuIds?: string[] } | undefined): Promise<void> {
  try {
    if (asOwner) {
      // Bot-written owner turns: only late taps / ✏️ answers carry menuIds (button picks are recorded in asks.answer).
      if (asOwner.menuIds?.length && !asOwner.restored) noteMenuAnswer(asOwner.menuIds, "late");
      return;
    }
    const replyRef = msg.reference?.messageId;
    if (!replyRef) return; // typed text without a reply names no menu (one channel holds menus of many topics)
    // Card voice-answer-closes-menu: a clarification, a question back, or a deferral is not an answer; the menu stays
    // open. A voice memo has no text yet: its transcript goes through answerByReply/answerByMatch later.
    if (!msg.content.trim() || leavesOpen(msg.content)) {
      log(`ask: reply leaves the menu open (${msg.content.trim() ? "asks back or defers" : "no text yet"})`);
      return;
    }
    // One hop up too: a reply in a stack thread to the copy/answer that itself points at the menu.
    const ref = await msg.fetchReference().catch(() => null);
    const stack = stackRouter.stackByThread(msg.channel.isThread() ? msg.channelId : null);
    noteMenuAnswer([replyRef, ref?.reference?.messageId], stack ? "stack-thread" : "reply", msg.content);
  } catch (e) {
    log(`ask: answer mark failed: ${(e as Error).message}`);
  }
}
// Owner ✅ reaction on a bot message = "I did it" (src/reactdone.ts, owner 2026-10-23).
const doneFollowUps = new DoneFollowUps((messageId) => void startDoneFollowUp(messageId));
const doneChannels = new Map<string, string>();
async function startDoneFollowUp(messageId: string): Promise<void> {
  const channelId = doneChannels.get(messageId);
  doneChannels.delete(messageId);
  if (!channelId) return;
  await markOwnerDone(messageId, { log }); // after the cancel window, so a removed ✅ changes nothing
  try {
    const ch = await client.channels.fetch(channelId);
    if (!ch || !ch.isTextBased() || !("send" in ch)) return;
    const guildPart = "guildId" in ch && ch.guildId ? ch.guildId : "@me";
    // Card fm-clean-channel (owner answer A): a tracked quick answer is archived first and the follow-up links the
    // archive copy; the pair is deleted after this follow-up has started.
    const pairId = fmCleaner?.d.ledger.get(messageId)?.pairId;
    const archived = pairId ? await fmCleaner!.archivePair(pairId) : undefined;
    const link = archived ?? `https://discord.com/channels/${guildPart}/${channelId}/${messageId}`;
    const text = followUpText(link);
    const note = await ch.send({ content: text, reply: { messageReference: messageId, failIfNotExists: false }, ...QUIET });
    log(`react-done: follow-up turn for ${messageId}`);
    if (pairId && archived) fmCleaner!.dueNow(pairId);
    await handle(note, { authorId: OWNER_ID, text });
  } catch (e) {
    log(`react-done: follow-up failed: ${(e as Error).message}`);
  }
}
async function ownerDoneReaction(r: MessageReaction | PartialMessageReaction, userId: string, added: boolean): Promise<void> {
  if (userId !== OWNER_ID || !isDoneEmoji(r.emoji.name)) return;
  if (!added) {
    if (doneFollowUps.remove(r.message.id)) {
      doneChannels.delete(r.message.id);
      log(`react-done: owner removed ✅ on ${r.message.id}; follow-up cancelled`);
    }
    return;
  }
  if (r.partial) r = await r.fetch();
  const msg = r.message.partial ? await r.message.fetch() : r.message;
  if (!isOwnerDone({ emoji: r.emoji.name, reactorId: userId, ownerId: OWNER_ID, messageAuthorId: msg.author?.id, botId: client.user?.id })) return;
  doneChannels.set(msg.id, msg.channelId);
  noteMenuAnswer([msg.id], "reaction");
  if (doneFollowUps.add(msg.id)) log(`react-done: owner ✅ on ${msg.id}; follow-up queued`);
}
client.on(Events.MessageReactionAdd, (r, user) => {
  if (needsYou && r.message.channelId === FIRSTMATE_CHANNEL_ID) needsYou.onReaction(user.id);
  void ownerDoneReaction(r, user.id, true).catch((e) => log(`react-done: ${(e as Error).message}`));
});
client.on(Events.MessageReactionRemove, (r, user) => {
  void ownerDoneReaction(r, user.id, false).catch((e) => log(`react-done: ${(e as Error).message}`));
});
client.on(Events.ThreadUpdate, (oldThread, newThread) => {
  if (oldThread.archived && !newThread.archived && channelGuide.isTargetChannel(newThread.id)) {
    seenGuideTargets.add(newThread.id);
    channelGuide.schedule(newThread.id);
  }
});
client.on(Events.MessageCreate, (msg) => {
  if (needsYou && msg.channelId === FIRSTMATE_CHANNEL_ID) needsYou.onMessage(msg);
  // Cards master-queue-auto-forward-firstmate & forward-finished-jobs-usage-to-firstmate:
  // accidental owner messages in 📋-master-queue, ✅-finished-jobs, or 📊-usage move to FIRSTMATE and route normally.
  const forwardCfg = {
    sourceChannelIds: [masterQueueChannelId, finishedJobsChannelId, usageChannelId],
    firstmateChannelId: FIRSTMATE_CHANNEL_ID,
    ownerId: OWNER_ID,
  };
  if (shouldForwardMasterQueueMessage(msg, forwardCfg)) {
    void forwardMasterQueueMessage(
      {
        id: msg.id,
        channelId: msg.channelId,
        content: msg.content,
        author: { id: msg.author.id, bot: msg.author.bot },
        webhookId: msg.webhookId,
        attachments: [...msg.attachments.values()].map((a) => ({ name: a.name, url: a.url, contentType: a.contentType })),
        delete: () => msg.delete(),
        reply: (payload) => msg.reply(payload),
      },
      forwardCfg,
      {
        getFirstmateChannel: async () => {
          const fm = await privateChannel(FIRSTMATE_CHANNEL_ID).catch(() => null);
          if (!fm) return null;
          return {
            send: async (payload) => {
              const sent = await fm.send(payload);
              return {
                id: sent.id,
                channelId: sent.channelId,
                url: sent.url,
                attachments: [...sent.attachments.values()].map((a) => ({ name: a.name, url: a.url, contentType: a.contentType })),
                reply: (p) => sent.reply(p),
                raw: sent,
              };
            },
          };
        },
        isVoice: (a) => isVoice({ name: a.name, contentType: a.contentType ?? null }),
        transcribe,
        isIbkrInstruction: (t) => pauseall.isIbkrInstruction(t),
        onIbkrYield: (t) => ibkrYield(t),
        onForwarded: (ev) => {
          if (!shouldRecordOwnerPrompt({ authorId: ev.authorId, ownerId: OWNER_ID, relayedOwner: true, text: ev.text, attachmentCount: ev.attachments.length + (ev.voice ? 1 : 0) })) return;
          recordOwnerPrompt(
            {
              id: ev.sourceMessageId,
              aliases: [ev.sourceMessageId, ev.movedMsg.id],
              at: msg.createdTimestamp || Date.now(),
              origin: "forwarded",
              sourceChannelId: ev.sourceChannelId,
              sourceChannelName: promptChannelName(ev.sourceChannelId),
              sourceUrl: ev.deletedOriginal ? ev.movedMsg.url : msg.url,
              sourceDeleted: ev.deletedOriginal,
              movedMessageId: ev.movedMsg.id,
              movedUrl: ev.movedMsg.url,
              text: ev.text,
              voice: ev.voice,
              attachments: ev.attachments.map((a) => a.name),
              ...(isolatedTag(models.resolveOverride(modelOverrides, FIRSTMATE_CHANNEL_ID, null)) ? { noSummarize: true } : {}),
              destChannelId: FIRSTMATE_CHANNEL_ID,
              destChannelName: promptChannelName(FIRSTMATE_CHANNEL_ID, "👷-firstmate"),
              destUrl: ev.movedMsg.url,
            },
            true,
          );
        },
        resolveTagReply: (t) => {
          const ta = parseTagAsk(t);
          return ta ? tagReplyFromDisk(ta) : undefined;
        },
        routeToFirstmate: async (movedMsg, input) => {
          await handle(movedMsg.raw as Message, input);
        },
        log,
      },
    ).catch((e) => {
      log(`master-queue-forward error: ${(e as Error).message}`);
      void msg.reply({ content: `⚠️ I hit an error moving this message to FIRSTMATE: ${(e as Error).message.slice(0, 300)}. Please send it in FIRSTMATE.`, ...NO_PINGS }).catch(() => {});
    });
    return;
  }
  if (masterQueue && masterQueueChannelId && msg.channelId === masterQueueChannelId) masterQueue.onMessage(msg);
  if (msg.channelId === FIRSTMATE_CHANNEL_ID && !(msg.author.id === client.user?.id && isChannelGuide(msg.content))) fmTrackSystem(msg);
  channelGuide.onMessage(msg);
  if (statusKeeper && mirror.statusMsg(msg.channelId)) statusKeeper.onMessage(msg.channelId, msg.content, msg.author.id === client.user?.id);
  if (msg.channelId === FIRSTMATE_CHANNEL_ID && msg.author.id === OWNER_ID && pauseall.isIbkrInstruction(msg.content)) void ibkrYield(msg.content);
  // 🧠-local-omp channels: never reach Claude. Owner → one local-model OMP turn; everyone else is ignored.
  // Threads under a local-omp channel never reach the mirror or Claude: they are ignored.
  const loParent = msg.channel.isThread() ? msg.channel.parentId : null;
  if (loParent && localOmps.has(loParent)) return;
  const lo = localOmps.get(msg.channelId);
  if (lo) {
    const ompRoute = routeLocalOmp({ channelId: msg.channelId, authorId: msg.author.id, bot: msg.author.bot }, msg.channelId, OWNER_ID);
    if (ompRoute === "local-omp" && msg.content.trim()) {
      const isPrivateLocalChannel = CONFIG.veniceChannelIds.includes(msg.channelId) || CONFIG.uncensoredChannelIds.includes(msg.channelId);
      if (!isPrivateLocalChannel && !isLocalReset(msg.content) && shouldRecordOwnerPrompt({ authorId: msg.author.id, ownerId: OWNER_ID, isBot: msg.author.bot, isWebhook: Boolean(msg.webhookId), isSystem: msg.system, text: msg.content })) {
        recordOwnerPrompt({
          id: msg.id,
          aliases: [msg.id],
          at: msg.createdTimestamp || Date.now(),
          origin: "channel",
          sourceChannelId: msg.channelId,
          sourceChannelName: promptChannelName(msg.channelId),
          sourceUrl: msg.url,
          text: msg.content,
          noSummarize: true,
          destChannelId: msg.channelId,
          destChannelName: promptChannelName(msg.channelId),
          destUrl: msg.url,
        });
      }
      lo.handle(msg.content).catch((e) => log(`local-omp: ${(e as Error).message}`));
    }
    return;
  }
  // 🧠-local-model: this channel never reaches OMP/Claude. Owner → local model; everyone else is ignored.
  const route = routeMessage({ channelId: msg.channelId, authorId: msg.author.id, bot: msg.author.bot }, LOCAL_MODEL_CHANNEL_ID, OWNER_ID);
  if (route !== "other") {
    if (route === "local" && msg.content.trim()) {
      if (!isLocalReset(msg.content) && shouldRecordOwnerPrompt({ authorId: msg.author.id, ownerId: OWNER_ID, isBot: msg.author.bot, isWebhook: Boolean(msg.webhookId), isSystem: msg.system, text: msg.content })) {
        recordOwnerPrompt({
          id: msg.id,
          aliases: [msg.id],
          at: msg.createdTimestamp || Date.now(),
          origin: "channel",
          sourceChannelId: msg.channelId,
          sourceChannelName: promptChannelName(msg.channelId),
          sourceUrl: msg.url,
          text: msg.content,
          noSummarize: true,
          destChannelId: msg.channelId,
          destChannelName: promptChannelName(msg.channelId),
          destUrl: msg.url,
        });
      }
      localModel.handle(msg.content).catch((e) => log(`local-model: ${(e as Error).message}`));
    }
    return;
  }
  if (!(msg.author.id === client.user?.id && (isBoardText(msg.content) || isMasterBoard(msg.content) || isChannelGuide(msg.content)))) keepBoardLast(msg.channelId);
  if (msg.author.id === OWNER_ID && !queueBoards.has(msg.channelId)) void clearStaleBoards(msg);
  // "show tag X" (card fm-card-tags): answered from items.json at once, never a Claude turn.
  const tagAsk = msg.author.id === OWNER_ID ? parseTagAsk(msg.content) : undefined;
  const tagText = tagAsk ? tagReplyFromDisk(tagAsk) : undefined;
  if (tagText) {
    if (shouldRecordOwnerPrompt({ authorId: msg.author.id, ownerId: OWNER_ID, isBot: msg.author.bot, isWebhook: Boolean(msg.webhookId), isSystem: msg.system, text: msg.content })) {
      recordOwnerPrompt({
        id: msg.id,
        aliases: [msg.id],
        at: msg.createdTimestamp || Date.now(),
        origin: msg.channelId === FIRSTMATE_CHANNEL_ID ? "firstmate" : "channel",
        sourceChannelId: msg.channelId,
        sourceChannelName: promptChannelName(msg.channelId),
        sourceUrl: msg.url,
        text: msg.content,
        noSummarize: true,
        destChannelId: msg.channelId,
        destChannelName: promptChannelName(msg.channelId),
        destUrl: msg.url,
      });
    }
    void msg.reply({ content: tagText.slice(0, 1990), ...NO_PINGS }).catch((e) => log(`tag reply: ${(e as Error).message}`));
    return;
  }
  handle(msg).catch((e) => {
    log(`handler error: ${(e as Error).message}`);
    // Card voice-long-transcript: an owner message never fails silently.
    if (msg.author.id === OWNER_ID)
      void msg.reply({ content: `⚠️ I hit an error with this message and did not start a run: ${(e as Error).message.slice(0, 300)}. Please send it again.`, ...NO_PINGS }).catch(() => {});
  });
});
/** Owner joins "🎧 OMP Voice" = voice mode on; owner leaves = off. Nobody else can turn it on. */
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.id !== OWNER_ID || newState.guild.id !== GUILD_ID) return;
  if (newState.channelId === oldState.channelId) return;
  if (newState.channelId === VOICE_CHANNEL_ID && newState.channel) {
    voicechat.ownerJoined();
    warmCall.warmUp(); // card jev-voice-warm-front: the call's first turn finds the connection open
    void voicechat.stay(newState.channel).catch((e) => log(`voice join: ${(e as Error).message}`)); // no-op when already connected
    return;
  }
  if (oldState.channelId === VOICE_CHANNEL_ID) voicechat.ownerLeft();
});
async function handleApproveButton(i: ButtonInteraction): Promise<void> {
  const ok = buttonAllowed({
    userId: i.user.id,
    ownerId: OWNER_ID,
    guildId: i.guildId,
    ownGuildId: GUILD_ID,
    isDM: !i.inGuild(),
    messageAuthorId: i.message.author.id,
    botId: client.user?.id,
  });
  if (!ok) {
    log(`approve-button: refused from ${i.user.id}`);
    await i.reply({ content: "Only the owner can approve.", flags: MessageFlags.Ephemeral });
    return;
  }
  const id = i.customId.slice(APPROVE_PREFIX.length);
  const r = approvals.approveButton(id, "the owner");
  if (r !== "unknown" && r !== "off") onOwnerStepChanged();
  log(`approve-button: ${id} -> ${r}`);
  const text = {
    started: `▶️ \`${id}\` approved — running. The result follows here.`,
    gone: `\`${id}\` is no longer pending (already ran, denied or expired).`,
    changed: `\`${id}\` changed after it was posted. Nothing ran.`,
    expired: `\`${id}\` expired. Nothing ran.`,
    unknown: `\`${id}\` is not a pending approval I posted.`,
    off: "Trusted mode is off, so the button is disabled. Use the HEELER approval tab.",
  }[r];
  // Card deny-button: an Approve tap on a denied message keeps its "⛔ Denied" line and disabled buttons.
  if (!(r === "gone" && i.message.content.includes(DENIED_LINE))) await i.update({ components: [] }).catch(() => {});
  else await i.deferUpdate().catch(() => {});
  await i.followUp({ content: text, ...QUIET });
}

const crownLogin = new CrownLogin(
  async () => {
    const ch = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null; // FIRSTMATE channel
    return ch?.isSendable() ? ch : null;
  },
  (id) => id === OWNER_ID,
  log,
);
// Personal email + calendar feeds (card personal-email-feed, docs/designs/personal-email-feed.md): off without config.personalFeed.
const PFEED_CFG = CONFIG.personalFeed;
const personalFeed = PFEED_CFG
  ? new PersonalFeed({
      store: new FeedStore(join(STATE_DIR, "personal-feed.sqlite")),
      cfg: PFEED_CFG,
      channel: async (id): Promise<FeedChannel | null> => {
        // Card personal-feed-unreachable-alert: null only when Discord says the channel is unknown (10003), the bot has
        // no access (50001) or the id is not valid (50035); any other failure is passing and throws.
        const ch = await client.channels.fetch(id).catch((e: unknown) => {
          if (feedFetchGone(e)) return null;
          throw e;
        });
        if (!ch?.isSendable() || !("messages" in ch)) return null;
        return {
          // Raw API payloads (render.ts); discord.js passes embed/component JSON through.
          send: async (p) => {
            const m = await ch.send(p as unknown as Parameters<typeof ch.send>[0]);
            return { id: m.id, url: m.url };
          },
          edit: async (mid, p) => {
            await ch.messages.edit(mid, p as unknown as Parameters<typeof ch.messages.edit>[1]);
          },
        };
      },
      isOwner: (id) => id === OWNER_ID,
      guildId: GUILD_ID,
      log,
      rawSubject: async (gid) => {
        const m = (await gwsRead("messages.get", { userId: "me", id: gid, format: "metadata", metadataHeaders: ["Subject"] })) as GmailMessage;
        return parseMessage(m).subject;
      },
      // Card personal-feed-postfail-alert: drop + recovery lines go to #omp-alerts (held while alerts are paused).
      alert: (text, quiet) => sendOpsAlert(text, quiet),
    })
  : null;
// Nightly daily-skill-bot AAR fix proposals approve/reject queue (card greg-nightly-aar-queue).
const aarQueue = new AarProposalQueue({
  runsDir: process.env.OMP_AAR_RUNS_DIR ?? join(homedir(), ".local", "state", "daily-skill-bot", "runs"),
  stateFile: join(STATE_DIR, "aar-proposals.json"),
  fmDir: FM_DIR,
  fmBin: FM_BIN,
  dashboardUrl: DASHBOARD_BASE_URL,
  ownerId: OWNER_ID,
  botUserId: () => client.user?.id,
  isAlertsPaused: () => readPause() !== null,
  getChannel: async (): Promise<AarChannel | null> => {
    if (!DEV_CHANNEL_ID || !client.isReady()) return null;
    const ch = await privateChannel(DEV_CHANNEL_ID);
    if (!ch || !("messages" in ch)) return null;
    return {
      channelId: DEV_CHANNEL_ID,
      send: async (p) => {
        const m = own(await ch.send(p as unknown as Parameters<typeof ch.send>[0]));
        return { id: m.id, url: m.url };
      },
      edit: async (mid, p) => {
        await ch.messages.edit(mid, p as unknown as Parameters<typeof ch.messages.edit>[1]);
      },
    };
  },
  log,
});
// OMP session commands (card omp-discord-commands-build, owner pick 2026-10-21). Phases are switched on one by
// one after their live test (SESSION_PHASES); src/sessioncmds.ts holds the commands, docs/omp-commands.md the routes.
const SESSION_PHASES = 3;
const SESSION_COMMANDS = [PHASE1, PHASE2, PHASE3].slice(0, SESSION_PHASES).flat();
const SESSION_NAMES = new Set(SESSION_COMMANDS.map((c) => c.name));
/** The OMP session a Discord channel/thread uses for normal turns (same key logic as handle()). */
function sessionCtxFor(channel: Interaction["channel"], channelId: string): SessionCtx | string {
  if (!channel) return "I can't see this channel.";
  const isThread = channel.isThread();
  const parentId = isThread ? channel.parentId : null;
  const paneRoute = mirror.resolve(channelId, parentId);
  const threadId = paneRoute.entry ? paneRoute.threadId : isThread ? channelId : null;
  const override = models.resolveOverride(modelOverrides, channelId, parentId);
  const ctx = (key: string, cwd: string, stack?: string): SessionCtx => {
    const model = override ?? models.stackModel(stack);
    const k = qwenSessionKey(key, model);
    return { key: k, dir: sessionDir(k), cwd, channelId, model, isolatedArgs: isolatedTag(model) ? modelArgs(model) : [], modelArgs: (file) => [...modelArgs(runModel(model, defaultModel(), file ? storedModel(file) : undefined)), ...models.stackArgs(stack)] };
  };
  const sk = stackRouter.stackByThread(threadId);
  if (sk) return ctx(stackSessionKey(sk.name), sk.cwd, sk.name);
  const m = paneRoute.entry;
  if (m) {
    // Mirrored Herdr channels: turns may continue the pane's own session file, and FIRSTMATE must never be
    // compacted/cleared/branched from here. Only read-only views work (WRITE_ACTIONS are refused).
    const c = ctx(sideSessionKey(m, threadId), m.cwd && existsSync(m.cwd) ? m.cwd : join(homedir(), "Github"));
    return { ...c, protectedReason: `#${m.name} mirrors a Herdr pane${c.key === FIRSTMATE_SESSION.key ? " (FIRSTMATE)" : ""}. Only read-only views work here; change that session in the pane itself.` };
  }
  const isDM = channel.type === ChannelType.DM;
  const info = { authorId: OWNER_ID, authorIsBot: false, guildId: isDM ? null : GUILD_ID, channelId, isDM, isThread, parentId };
  const al = alertListenRoute(info, ALERT_CHANNELS);
  if (al?.kind === "thread") {
    const alertStack = stackRouter.stack(al.stack);
    if (alertStack) return ctx(stackSessionKey(alertStack.name), alertStack.cwd, alertStack.name);
  }
  const r = route(info);
  if (r.kind === "ignore") return "This channel has no OMP session.";
  if (r.kind === "dm") return ctx(`dm-${channelId}`, r.cwd);
  if (r.kind === "thread") return ctx(channelId, r.cwd);
  if (channel.type === ChannelType.GuildVoice) return ctx(`voice-${channelId}`, r.cwd);
  return "Each task thread here has its own session. Use this command inside the thread.";
}
const sessionCmds = new SessionCommands({
  ownerId: OWNER_ID,
  ompBin: OMP_BIN,
  stateFile: join(STATE_DIR, "session-commands.json"),
  overlayDir: join(STATE_DIR, "mode-overlays"),
  resolve: sessionCtxFor,
  busy: (channelId) => [...queue.status().running, ...queue.status().queued].some((x) => jobKeys.get(x.id) === channelId),
  runTurn: async (channel, text) => {
    const note = own(await channel.send({ content: text, ...QUIET }));
    await handle(note, { authorId: OWNER_ID, text });
  },
  jobs: () => {
    const st = queue.status();
    return [
      ...st.running.map((j) => ({ id: j.id, label: j.preview || j.label, channelId: jobKeys.get(j.id) ?? "", since: j.since, running: true })),
      ...st.queued.map((j) => ({ id: j.id, label: j.preview || j.label, channelId: jobKeys.get(j.id) ?? "", since: j.since, running: false })),
    ];
  },
  stopJob: (id) => {
    if (cancelQueued(id)) {
      return "🛑 Cancelled before it started.";
    }
    const key = jobKeys.get(id);
    if (key && stopRun(key)) return "🛑 Stopping…";
    return "That job already finished.";
  },
  sessionDirFor: (key) => sessionDir(key),
  log,
});
/** 🔁 Retry under a failed run: job id -> the message and text to run again. */
const retryJobs = new Map<string, { msg: Message; text: string; attachments: { name: string; url: string }[] }>();
/** UX item 7: owner messages that already had their one automatic retry. */
const autoRetried = new RetryLedger();
/** Bot job ids whose failure scheduled an automatic retry (not counted as failed on the Master queue). */
const autoRetryIds = new Set<number>();

// Owner 2026-10-15: /cpu, /gpu, /memory and /stats report the rig's usage; /usage shows AI provider limits
// like `omp usage`; /rgb toggles the rig lights (state:on|off sets them). Guild commands (they appear at once).
const STAT_COMMANDS: (ApplicationCommandDataResolvable & { name: string })[] = [
  { name: "cpu", description: "Rig CPU usage, load, temperature and top programs" },
  { name: "gpu", description: "Rig GPU load, VRAM, temperature, power and top programs" },
  { name: "memory", description: "Rig memory and swap usage and top programs" },
  { name: "stats", description: "Rig CPU, GPU and memory in one report" },
  { name: "usage", description: "AI provider usage limits for every account (like omp usage)" },
  {
    name: "rgb",
    description: "Toggle all rig lights, or set them on or off",
    options: [
      {
        type: ApplicationCommandOptionType.String,
        name: "state",
        description: "on or off (leave empty to toggle)",
        required: false,
        choices: [
          { name: "on", value: "on" },
          { name: "off", value: "off" },
        ],
      },
    ],
  },
  ...(() => {
    const svc = (list: readonly string[], desc: string) => ({
      type: ApplicationCommandOptionType.String as const,
      name: "service",
      description: desc,
      required: true,
      choices: list.map((s) => ({ name: s, value: s })),
    });
    return [
      { name: "services", description: "Status of the bot, radio, IG bot, IBKR monitor, Sunshine and other services" },
      { name: "logs", description: "Last 20 log lines of one service", options: [svc(Object.keys(rig.SERVICES), "Which service")] },
      { name: "disk", description: "Free space per drive and the largest folders in ~" },
      { name: "positions", description: "Open IBKR positions and P&L (read-only)" },
      { name: "restart", description: "Restart one service (asks first)", options: [svc(rig.RESTARTABLE, "Which service")] },
      { name: "panes", description: "Herdr tabs on the rig" },
      { name: "net", description: "Tailscale exit node, egress location, ping to the peer machine" },
      { name: "stream", description: "Sunshine status, monitor power and VRAM leak check" },
      {
        name: "remind",
        description: "Set an Omarchy reminder on the rig, in plain words",
        options: [
          { type: ApplicationCommandOptionType.String as const, name: "what", description: "When and what, e.g. in 2 hours call mom · tomorrow 9am pay rent", required: true, max_length: 300 },
        ],
      },
      { name: "nest", description: "Nest thermostat temperatures and modes" },
      {
        name: "blinds",
        description: "TaHoma blinds: list plus open/stop/close/My buttons",
        options: [{ type: ApplicationCommandOptionType.String as const, name: "blind", description: "Blind or room, e.g. office, living room, master bedroom 2 (default: all)", required: false, max_length: 60 }],
      },
      { name: "radio", description: "Lofi Radio status and recent log" },
      { name: "crown", description: "Market Newsletter open and closed trades" },
      { name: "updates", description: "Pending repo and AUR updates (list only)" },
      { name: "mac", description: "Is the Mac reachable, uptime and battery" },
      { name: "automations", description: "All timers (rig + RemoteVPS): next/last run, result; Run now / Pause / Resume" },
      { name: "pause", description: "Pause all agent work: the queue starts nothing new; fm-spawn and sweeps wait", options: [{ type: ApplicationCommandOptionType.String as const, name: "reason", description: "Why (shown on the boards)", required: false, max_length: 200 }] },
      { name: "resume-work", description: "Resume agent work after /pause and continue the saved sessions" },
    ];
  })(),
  { name: "models", description: "Show or switch the model used in this channel" },
  { name: "model", description: "Show or switch the model used in this channel (same as /models)" },
  {
    name: "alerts",
    description: "Pause or resume owner alerts (#omp-alerts, Needs-you pings, OMP notices); every pause ends by itself",
    options: [
      {
        type: ApplicationCommandOptionType.String,
        name: "action",
        description: "Pause for how long, resume now, or show the state",
        required: true,
        choices: ["1h", "4h", "8h", "24h", "resume", "status"].map((v) => ({ name: /^\d/.test(v) ? `pause ${v}` : v, value: v })),
      },
      { type: ApplicationCommandOptionType.String, name: "reason", description: "Shown on the boards (optional)", required: false },
    ],
  },
  { name: "voice-change", description: "Pick the voice that reads answers aloud (hear samples first)" },
  { name: "voice-status", description: "Show the text-to-speech voice and whether the speech server answers" },
  { name: "help", description: "List the bot's slash commands" },
];
/** /help text: every registered command with its description and options. */
function helpText(): string {
  const lines = ["📖 **Slash commands**", "———————————"];
  for (const c of STAT_COMMANDS.filter((x) => commandEnabled(x.name))) {
    const opts = "options" in c && Array.isArray(c.options) ? (c.options as { name: string; choices?: { name: string }[] }[]) : [];
    const args = opts.map((o) => ` [${o.name}:${o.choices?.map((x) => x.name).join("|") ?? "…"}]`).join("");
    lines.push(`\`/${c.name}${args}\` · ${"description" in c ? c.description : ""}`);
  }
  for (const c of SESSION_COMMANDS) lines.push(`\`/${c.name}\` · ${"description" in c ? c.description : ""}`);
  lines.push("`/handoff to:<channel> [note]` · Move this conversation to another channel (also: long-press a message → Apps → Send to another channel)");
  lines.push("", "💬 Anything else: just write a message here.");
  return lines.join("\n");
}
// Owner 2026-10-19 watchdog: every 10 s, a listed channel whose last message is a plain time-limit stop and that
// has no running/queued job gets "continue" (a stop the in-run auto-continue missed, e.g. right before a restart).
const watchdogHandled = new Set<string>();
client.once(Events.ClientReady, () => {
  const ids = [...new Set([...CONFIG.timeLimitContinueChannelIds, ...CONFIG.unrestrictedChannelIds])];
  if (!ids.length) return;
  log(`continue watchdog: ${ids.length} channel(s), every 10 s`);
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      for (const id of ids) {
        const ch = await client.channels.fetch(id).catch(() => null);
        if (!ch || !ch.isTextBased() || ch.isDMBased()) continue;
        // Newest first; 10 messages, because board reprints and split partial output can follow the notice.
        const recent = [...((await ch.messages.fetch({ limit: 10 }).catch(() => null))?.values() ?? [])];
        const busy = [...jobKeys.values()].includes(id);
        const hit = watchdogContinue(recent.map((m) => ({ id: m.id, fromBot: m.author.id === client.user?.id, content: m.content })), busy, watchdogHandled);
        const last = hit ? recent.find((m) => m.id === hit) : undefined;
        if (!hit || !last) continue;
        watchdogHandled.add(hit);
        log(`continue watchdog: ${id} stopped at the time limit; sending continue`);
        await ch.send({ content: "🔁 Watchdog: the last turn stopped at the time limit. Continuing automatically.", ...QUIET }).catch(() => {});
        void handle(last, { authorId: OWNER_ID, text: "continue", attachments: [], restored: true }).catch((e) => log(`continue watchdog ${id}: ${(e as Error).message}`));
      }
    } finally {
      running = false;
    }
  }, 10_000);
});
client.once(Events.ClientReady, (c) => {
  // Owner 2026-10-15: swap the old board's "Restart pending" line for "Restarted".
  const rev = LIVE_BUILD.commit ? LIVE_BUILD.commit.slice(0, 7) : spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_DIR, encoding: "utf8" }).stdout.trim();
  for (const [chId, msgId] of Object.entries(takePendingBoards(STATE_DIR))) {
    void (async () => {
      const ch = await c.channels.fetch(chId).catch(() => null);
      if (!ch?.isTextBased()) return;
      const m = await ch.messages.fetch(msgId).catch(() => null);
      if (!m) return void log(`restarted: board ${msgId} gone`);
      const text = markRestarted(m.content, rev);
      if (text !== m.content) await m.edit({ content: text }).then(() => log(`board ${msgId}: marked restarted`)).catch((e) => log(`restarted edit: ${(e as Error).message}`));
    })();
  }
  const guild = c.guilds.cache.get(GUILD_ID);
  if (!guild) return void log("slash commands: guild not in cache");
  guild.commands
    .set([...STAT_COMMANDS.filter((x) => commandEnabled(x.name)), ...SESSION_COMMANDS, ...HANDOFF_COMMANDS])
    .then((set) => log(`slash commands registered: ${[...set.values()].map((x) => `/${x.name}`).join(" ")}`))
    .catch((e) => log(`slash commands: ${(e as Error).message}`));
});
/** Card omp-pause-button: last seen maintenance pause state (the 5 s timer redraws the boards when it changes). */
let lastMaintPaused = readMaintPause() !== null;
/**
 * ⏸️ Pause = `omp-maintenance pause <reason>`; ▶️ Resume = `omp-maintenance resume` (continues the saved sessions,
 * then removes the flag). Resume can wait for sessions, so it runs detached; the 5 s timer sees the flag go away.
 */
/** Live work for the ⏸️ Pause all button: bot jobs running/queued, or a FIRSTMATE card in state running. */
function masterWorkActive(): boolean {
  const st = queue.status();
  if (st.running.length + st.queued.length > 0) return true;
  const cards = readCards(process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json"));
  if (!cards) return true; // unreadable tracker: keep the button rather than hide a needed control
  return showMaintButton(false, 0, cards);
}

/** Card pause-all-unreliable: real pause (Esc to working panes, running cards paused) and the IBKR yield. */
const rigHerdr: pauseall.Herdr = (args) => herdrOn({ machine: "rig" } as InjectTarget, args, 20_000);
const fmRun: pauseall.Fm = async (args) => {
  try {
    const r = await execFileAsync(FM_BIN, args, { env: { ...process.env, FM_BY: "bot:pause-all" }, timeout: 15_000 });
    return { code: 0, out: String(r.stdout) };
  } catch (e) {
    log(`pause-all: fm ${args.slice(0, 3).join(" ")} failed: ${(e as Error).message.slice(0, 200)}`);
    // Keep fm's exit code: 3 = "card moved" (compare-and-set miss), which resume treats as moved, not as an error.
    const code = e && typeof e === "object" && "code" in e ? e.code : undefined;
    return { code: typeof code === "number" && code > 0 ? code : 1, out: "" };
  }
};
function trackerCards(): pauseall.Card[] {
  try {
    // Card pause-resume-emergency: parseCards drops `job`, so pause-all paused 0 cards (11-07 21:37).
    return pauseall.parseTrackerCards(readFileSync(ITEMS_FILE, "utf8"));
  } catch {
    return [];
  }
}
async function postFirstmate(text: string): Promise<void> {
  if (!FIRSTMATE_CHANNEL_ID) return;
  const ch = await privateChannel(FIRSTMATE_CHANNEL_ID).catch(() => null);
  await ch?.send({ content: text, allowedMentions: { parse: [] } }).catch(() => undefined);
}
/** After the flag is written: stop bot runs outside FIRSTMATE, Esc every working pane, pause running cards, report. */
async function hardPause(why: string): Promise<void> {
  queueOrchestratorActor.send({ type: "HARD_PAUSE", reason: why });
  const selection = selectHardPauseTargets(queue.status().running, {
    firstmateChannelId: FIRSTMATE_CHANNEL_ID,
    jobKeys,
    reason: why,
    hub: turboHub,
  });
  let botStopped = 0;
  for (const t of selection.targets) botStopped += Number(stopRun(t.stopChannelId));
  try {
    const r = await pauseall.pause({ reason: why, kind: "all", herdr: rigHerdr, fm: fmRun, tracker: trackerCards, stateFile: PAUSE_STATE });
    log(`pause-all: ${JSON.stringify(r)}`);
    const left = trackerCards().filter((c) => c.s === "running").length;
    await postFirstmate(`⏸️ ${pauseall.pauseSummary(r, "Pause all")} Bot jobs stopped: ${botStopped}. Cards still running: ${left}${left ? " (FIRSTMATE's own)" : ""}. ▶️ Resume all restarts them.`);
  } catch (e) {
    log(`pause-all failed: ${(e as Error).message}`);
    await postFirstmate(`❌ Pause all: the flag is set (no new jobs), but interrupting panes failed: ${(e as Error).message.slice(0, 300)}`);
  }
  masterQueue?.schedule(0, true);
}

/**
 * IBKR priority (card pause-all-unreliable): an owner IBKR position/portfolio instruction in FIRSTMATE makes running
 * non-trading cards yield at once (Esc to their panes, card paused). A message with "dry run" only reports the plan.
 * They continue (continue prompt, card running) when no FIRSTMATE bot turn has run for YIELD_QUIET_MS.
 */
const YIELD_QUIET_MS = 3 * 60_000;
let lastFirstmateBusy = 0;
let yieldBusy = 0; // yields in flight; the resume timer waits for them
let yieldResuming = false;
async function ibkrYield(text: string): Promise<void> {
  lastFirstmateBusy = Date.now();
  yieldBusy++;
  const dryRun = /\bdry[- ]?run\b/i.test(text);
  if (!dryRun) queueOrchestratorActor.send({ type: "IBKR_YIELD_START", key: FIRSTMATE_CHANNEL_ID, isFirstmateMirror: true });
  try {
    const yieldSel = selectYieldableJobs(queue.status().running, {
      firstmateChannelId: FIRSTMATE_CHANNEL_ID,
      jobKeys,
      isTradingJob: (job, stopChId) => {
        const ch = client.channels.cache.get(stopChId);
        const chName = ch && "name" in ch && typeof ch.name === "string" ? ch.name : undefined;
        const parent = ch && ch.isThread() ? ch.parent : null;
        const parentId = parent?.id ?? (ch && "parentId" in ch && typeof ch.parentId === "string" ? ch.parentId : undefined);
        const parentCached = parentId ? client.channels.cache.get(parentId) : undefined;
        const parentName = parent?.name ?? (parentCached && "name" in parentCached && typeof parentCached.name === "string" ? parentCached.name : undefined);
        const stackName = jobStacks.get(job.id) ?? jobStacksFallback.get(job.id);
        const mirrorName = mirror.byChannel(stopChId)?.name;
        return (
          isTradingChannel(stopChId, [
            CHANNELS[stopChId]?.name,
            ALERT_CHANNELS[stopChId]?.name,
            parentId ? CHANNELS[parentId]?.name : undefined,
            parentId ? ALERT_CHANNELS[parentId]?.name : undefined,
            chName,
            parentName,
            stackName,
            mirrorName,
            job.label,
          ]) || (parentId ? isTradingChannel(parentId, []) : false)
        );
      },
      dryRun,
      hub: turboHub,
    });
    let botYielded = 0;
    if (!dryRun) {
      for (const y of yieldSel.yieldable) botYielded += Number(stopRun(y.stopChannelId));
    }
    const r = await pauseall.pause({ reason: "yield to owner IBKR request", kind: "yield", herdr: rigHerdr, fm: fmRun, tracker: trackerCards, stateFile: YIELD_STATE, cards: (c) => !pauseall.isTradingCard(c), dryRun, verifyMs: dryRun ? 0 : 60_000 });
    log(`ibkr-yield${dryRun ? " (dry run)" : ""}: ${JSON.stringify({ ...r, botYielded, yieldableBotJobs: yieldSel.yieldable.length })}`);
    if (dryRun) await postFirstmate(`🧪 IBKR priority (dry run): would pause ${r.cards.length} non-trading card(s) (${r.cards.join(", ") || "none"}), Esc ${r.panes.length} pane(s), and yield ${yieldSel.yieldable.length} bot job(s). Nothing was changed; no order is placed.`);
    else if (r.cards.length || r.panes.length || botYielded) await postFirstmate(`🚦 IBKR priority: ${pauseall.pauseSummary(r, "non-trading jobs yielded")}${botYielded ? ` Bot jobs yielded: ${botYielded}.` : ""} They continue a few minutes after FIRSTMATE is idle.`);
  } catch (e) {
    log(`ibkr-yield failed: ${(e as Error).message}`);
  } finally {
    yieldBusy--;
    lastFirstmateBusy = Date.now();
  }
}
setInterval(() => {
  if (yieldBusy || yieldResuming || !existsSync(YIELD_STATE) || readMaintPause()) return;
  if (FIRSTMATE_CHANNEL_ID && hasFirstmateActiveJobs([...queue.status().running, ...queue.status().queued], FIRSTMATE_CHANNEL_ID, jobKeys, turboHub)) lastFirstmateBusy = Date.now();
  if (Date.now() - lastFirstmateBusy < YIELD_QUIET_MS) return;
  yieldResuming = true;
  void pauseall.resume({ herdr: rigHerdr, fm: fmRun, stateFile: YIELD_STATE, prompt: true }).then((r) => {
    queueOrchestratorActor.send({ type: "IBKR_YIELD_END" });
    log(`ibkr-yield resume: ${JSON.stringify(r)}`);
    if (r.cards.length) void postFirstmate(`▶️ IBKR request done: ${r.cards.length} yielded job(s) continue (${r.cards.join(", ")}).`);
  }).catch((e: Error) => log(`ibkr-yield resume failed: ${e.message}`)).finally(() => { yieldResuming = false; lastFirstmateBusy = Date.now(); });
}, 30_000).unref?.();

/** Card pause-all-live-button-check: test allowlist mode for the real ⏸️/▶️ buttons (see pauseall.readTestAllowlist). */
const PAUSE_TEST_ALLOWLIST = join(STATE_DIR, "pause-test-allowlist.json");
async function testMaintAction(i: ChatInputCommandInteraction | ButtonInteraction, action: "pause" | "resume", allow: pauseall.TestAllowlist | null): Promise<void> {
  const tag = allow ? `🧪 Test mode (cards ${allow.cards.join(", ")}; panes ${allow.panes.join(", ")}; until ${allow.until.slice(11, 16)}Z)` : "🧪 Test mode";
  if (action === "pause" && allow) {
    const t0 = Date.now();
    const r = await pauseall.pause({ reason: "live button test (allowlist)", kind: "all", herdr: rigHerdr, fm: fmRun, tracker: trackerCards, stateFile: PAUSE_TEST_STATE, cards: pauseall.allowlistFilter(allow), onlyPanes: allow.panes, verifyMs: 30_000 });
    log(`pause-all test: ${JSON.stringify(r)}`);
    const msg = `⏸️ ${tag}: ${pauseall.pauseSummary(r, "Pause")} in ${Math.round((Date.now() - t0) / 1000)} s. No other pane, card or bot job was touched.`;
    await i.editReply(msg).catch(() => {});
    await postFirstmate(msg);
  } else {
    if (!pauseall.readState(PAUSE_TEST_STATE)) return void (await i.editReply(`▶️ ${tag}: nothing is paused.`).catch(() => {}));
    const r = await pauseall.resume({ herdr: rigHerdr, fm: fmRun, stateFile: PAUSE_TEST_STATE, prompt: true });
    log(`pause-all test resume: ${JSON.stringify(r)}`);
    const msg = `▶️ ${tag}: ${r.cards.length} card(s) back to running (${r.cards.join(", ") || "none"}); continue prompt to ${r.prompted.length} pane(s).${r.errors.length ? ` Errors: ${r.errors.join("; ")}` : ""}`;
    await i.editReply(msg).catch(() => {});
    await postFirstmate(msg);
  }
  masterQueue?.schedule(0, true);
}

async function maintAction(i: ChatInputCommandInteraction | ButtonInteraction, action: "pause" | "resume", reason: string): Promise<void> {
  await i.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});
  const testAllow = pauseall.readTestAllowlist(PAUSE_TEST_ALLOWLIST);
  const mode = pauseall.testModeDecision({ action, maintPaused: readMaintPause() !== null, allowFileExists: existsSync(PAUSE_TEST_ALLOWLIST), allow: testAllow, testStatePresent: pauseall.readState(PAUSE_TEST_STATE) !== null });
  if (mode === "test") return testMaintAction(i, action, testAllow);
  if (mode === "refuse") return void (await i.editReply(`🧪 Test allowlist ${PAUSE_TEST_ALLOWLIST} is broken or expired, or a test pause is still saved. Nothing was paused. Fix or remove the file (resume the test first).`).catch(() => {}));
  const was = readMaintPause();
  if (action === "pause" && was) return void (await i.editReply(`⏸️ Already paused: ${was.reason}.`).catch(() => {}));
  // Saved paused cards still count as paused (card pause-resume-emergency): resume restores them even without the flag.
  if (action === "resume" && !was && !pauseall.readState(PAUSE_STATE)) return void (await i.editReply("▶️ Work is not paused.").catch(() => {}));
  if (action === "pause") {
    const why = reason.trim() || `paused from Discord by ${i.user.username}`;
    const { promise, resolve } = Promise.withResolvers<string>();
    execFile(MAINT_BIN, ["pause", why], { timeout: 60_000 }, (e, _o, se) => resolve(e ? `${e.message} ${String(se).slice(-300)}` : ""));
    const err = await promise;
    log(`maintenance pause from Discord: ${why}${err ? ` (error: ${err})` : ""}`);
    if (readMaintPause()) {
      const n = pauseNotice(why);
      const b = new ButtonBuilder().setCustomId(n.button.customId).setLabel(n.button.label).setEmoji(n.button.emoji).setStyle(ButtonStyle.Success);
      await i.editReply({ content: n.content, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(b)] }).catch(() => {});
      void hardPause(why);
    } else await i.editReply(`❌ Pause failed: ${err.slice(0, 500)}`).catch(() => {});
  } else if (!was) {
    // Card pause-resume-emergency (review): the flag is gone but cards are still saved as paused. Restore only the
    // cards; omp-maintenance resume would send the continue prompt again to sessions an earlier resume continued.
    const r = await pauseall.resume({ herdr: rigHerdr, fm: fmRun, stateFile: PAUSE_STATE });
    queueOrchestratorActor.send({ type: "PAUSE_OFF" });
    log(`pause-all resume (no flag): ${JSON.stringify(r)}`);
    const msg = `▶️ Restored ${r.cards.length} saved paused card(s) to running (${r.cards.join(", ") || "none"}).${r.moved.length ? ` Kept ${r.moved.length} card(s) that moved on since the pause (${r.moved.join(", ")}).` : ""}${r.errors.length ? ` Errors: ${r.errors.join("; ")}` : ""}`;
    await i.editReply(msg).catch(() => {});
    await postFirstmate(msg);
  } else {
    // A fixed transient unit: a second tap cannot start a second resume (duplicate continue prompts), and a bot
    // restart does not kill it (review 2026-10-30).
    const { promise, resolve } = Promise.withResolvers<string>();
    execFile("systemd-run", ["--user", "--unit=omp-maintenance-resume-now", "--collect", MAINT_BIN, "resume"], { timeout: 30_000 }, (e, _o, se) => resolve(e ? String(se || e.message) : ""));
    const err = await promise;
    if (err) {
      log(`maintenance resume: ${err}`);
      return void (await i.editReply(/already (loaded|exists)|already active/i.test(err) ? "▶️ Resume is already running." : `❌ Resume failed: ${err.slice(0, 500)}`).catch(() => {}));
    }
    log("maintenance resume from Discord");
    queueOrchestratorActor.send({ type: "PAUSE_OFF" });
    // omp-maintenance resume clears the flag at once, then prompts the saved sessions; here the cards go back to running.
    void pauseall.resume({ herdr: rigHerdr, fm: fmRun, stateFile: PAUSE_STATE }).then((r) => {
      log(`pause-all resume: ${JSON.stringify(r)}`);
      void postFirstmate(`▶️ Resume all: ${r.cards.length} card(s) back to running (${r.cards.join(", ") || "none"}); paused sessions get a continue prompt now.${r.moved.length ? ` Kept ${r.moved.length} card(s) that moved on since the pause (${r.moved.join(", ")}).` : ""}${r.errors.length ? ` Errors: ${r.errors.join("; ")}` : ""}`);
      masterQueue?.schedule(0, true);
    });
    await i.editReply("▶️ Resumed: the pause is off and the queue runs again; paused sessions get a continue prompt now.").catch(() => {});
  }
  masterQueue?.schedule(0, true);
}
async function handleStatCommand(i: ChatInputCommandInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) return void (await i.reply({ content: "These commands are for the owner only.", flags: MessageFlags.Ephemeral }));
  if (!commandEnabled(i.commandName)) return void (await i.reply({ content: `/${i.commandName} is turned off (config.json optionalCommands).`, flags: MessageFlags.Ephemeral }));
  if (i.commandName === "restart") {
    // Ask first: a private confirm button; the restart runs only after the owner presses it.
    const svc = i.options.getString("service", true);
    const yes = new ButtonBuilder().setCustomId(`${RSVC_PREFIX}${svc}`).setLabel(`Restart ${svc}`).setEmoji("🔄").setStyle(ButtonStyle.Danger);
    return void (await i.reply({ content: `🔄 Restart **${svc}**?`, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(yes)], flags: MessageFlags.Ephemeral }));
  }
  if (i.commandName === "automations") return void (await automations.handleCommand(i, AUTOMATIONS));
  if (i.commandName === "pause") return void (await maintAction(i, "pause", i.options.getString("reason") ?? ""));
  if (i.commandName === "resume-work") return void (await maintAction(i, "resume", ""));
  if (i.commandName === "models" || i.commandName === "model") return void (await i.reply({ ...modelsMenu(i.channelId), flags: MessageFlags.Ephemeral }));
  if (i.commandName === "voice-change") return void (await i.reply({ ...voicepick.pickerMenu(voicepick.readVoice(STATE_DIR)), flags: MessageFlags.Ephemeral }));
  if (i.commandName === "voice-status") return void (await i.reply({ content: await voiceStatus(), flags: MessageFlags.Ephemeral }));
  if (i.commandName === "blinds") {
    await i.deferReply();
    const target = (i.options.getString("blind") ?? "all").trim() || "all";
    const text = await rig.blinds().catch((e) => `❌ ${(e as Error).message.split("\n")[0]}`);
    return void (await i.editReply({ content: `${text}\n🎯 Buttons act on: **${target}**`, components: blindsRows(target), allowedMentions: { parse: [] } }));
  }
  // Card firstmate-channel-declutter (owner 2026-11-20): /usage is a private reply the owner can dismiss, like /models.
  // Card usage-report-shortened-codex (2026-11-26): render per-provider embeds so every account fits in one reply.
  if (i.commandName === "usage") {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const msg = await usageReportMessage(OMP_BIN);
      await i.editReply({ content: msg.content, embeds: msg.embeds, allowedMentions: { parse: [] } });
    } catch (e) {
      const errText = `⚠️ **/usage failed:** ${(e as Error).message.split("\n")[0]?.slice(0, 300)}`;
      log(`/usage error: ${(e as Error).message}`);
      await i.editReply({ content: errText, embeds: [], allowedMentions: { parse: [] } });
    }
    return;
  }
  await i.deferReply();
  let text: string;
  try {
    const name = i.commandName;
    text =
      name === "help" ? helpText()
      : name === "alerts" ? alertsCommand(i.options.getString("action", true), i.options.getString("reason") ?? "")
      : name === "rgb" ? await setRgb((i.options.getString("state") as "on" | "off" | null) ?? "toggle")
      : name === "services" ? await rig.services()
      : name === "logs" ? await rig.logs(i.options.getString("service", true), (s) => redact(s).text)
      : name === "disk" ? await rig.disk()
      : name === "positions" ? await rig.positions()
      : name === "panes" ? await rig.panes()
      : name === "net" ? await rig.net()
      : name === "stream" ? await rig.stream()
      : name === "remind" ? await rig.remind(i.options.getString("what", true))
      : name === "nest" ? await rig.nest()
      : name === "radio" ? await rig.radio((s) => redact(s).text)
      : name === "crown" ? await rig.crown()
      : name === "updates" ? await rig.updates()
      : name === "mac" ? await rig.mac()
      : await rigReport(name as StatKind);
  } catch (e) {
    // Never leave "is thinking…" hanging: answer with the error's first line.
    text = `⚠️ **/${i.commandName} failed:** ${(e as Error).message.split("\n")[0]?.slice(0, 300)}`;
    log(`/${i.commandName} error: ${(e as Error).message}`);
  }
  await i.editReply({ content: text, allowedMentions: { parse: [] } });
}
/** /voice-status: saved voice, speech server socket and unit state, cached samples. */
async function voiceStatus(): Promise<string> {
  const sock = join(process.env.XDG_RUNTIME_DIR ?? "/tmp", "omp-tts.sock");
  const serverUp = await new Promise<boolean>((res) => {
    const c = netConnect(sock);
    c.setTimeout(2000, () => (c.destroy(), res(false)));
    c.on("connect", () => (c.destroy(), res(true)));
    c.on("error", () => res(false));
  });
  const service = spawnSync("systemctl", ["--user", "is-active", "omp-tts.service"], { encoding: "utf8", timeout: 5000 }).stdout.trim() || "unknown";
  const cached = voicepick.ALL_VOICES.filter((v) => voicepick.cachedPreview(STATE_DIR, v)).length;
  return voicepick.statusText({ voice: voicepick.readVoice(STATE_DIR), serverUp, service, cached });
}
/** /voice-change menus: "use" saves the voice and removes the menu; "hear" posts a cached sample clip. */
async function handleVoicePick(i: StringSelectMenuInteraction): Promise<void> {
  if (i.user.id !== OWNER_ID) return void (await i.reply({ content: "Only the owner can change the voice.", flags: MessageFlags.Ephemeral }));
  const v = i.values[0] ?? "";
  if (!voicepick.isVoice(v)) return void (await i.reply({ content: "❌ Unknown voice.", flags: MessageFlags.Ephemeral }));
  if (i.customId.startsWith(voicepick.SET_PREFIX)) {
    voicepick.writeVoice(STATE_DIR, v);
    log(`/voice-change: ${v}`);
    return void (await i.update({ content: `✅ Voice set to **${voicepick.voiceLabel(v)}** (\`${v}\`). New spoken answers use it.`, components: [] }));
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  let file = voicepick.cachedPreview(STATE_DIR, v);
  if (!file) {
    const out = voicepick.previewPath(STATE_DIR, v);
    mkdirSync(dirname(out), { recursive: true });
    // Write to a temp name and rename on success: a cut-off or concurrent clip never lands in the cache (review).
    const tmp = `${out}.${process.pid}.${Date.now()}.tmp.ogg`;
    const made = await synthesize(voicepick.PREVIEW_TEXT, { voice: v, out: tmp, raw: true });
    if (made) {
      renameSync(tmp, out);
      file = out;
    } else rmSync(tmp, { force: true });
  }
  if (!file) return void (await i.editReply("❌ The speech server did not answer. Check `/voice-status`."));
  await i.editReply({ content: `🔊 **${voicepick.voiceLabel(v)}** (\`${v}\`)`, files: [new AttachmentBuilder(file, { name: `${v}.ogg` })] });
}
const RSVC_PREFIX = "rsvc:";
/** Orca #6 (owner 2026-10-19): /automations buttons and menus; every action goes to automations-actions.jsonl. */
const AUTOMATIONS: automations.AutoDeps = { ownerId: OWNER_ID, logFile: join(STATE_DIR, "automations-actions.jsonl"), log };
/** Orca #5 (owner 2026-10-19): Claude plan-limit watch: pinned countdowns + 80 %/95 % alerts in #omp-alerts. */
const limitWatch = new LimitWatch({
  ompBin: OMP_BIN,
  stateFile: join(STATE_DIR, "limitwatch.json"),
  dashboardFile: join(homedir(), "Documents", "reports", "web", "firstmate", "limits.json"),
  alert: async (text) => {
    const ch = await privateChannel(resolveChannel("omp-alerts") ?? "");
    if (!ch) throw new Error("#omp-alerts is not available");
    if (alertHeld(ch.id, text)) return;
    // Threshold alerts notify; reset/recovery notices (✅) are silent.
    await ch.send({ content: text, ...(text.startsWith("✅") ? QUIET : NO_PINGS) });
  },
  pin: async (text, where) => {
    const ch = await privateChannel(where.channel ?? resolveChannel("omp-alerts") ?? "");
    if (!ch || !("messages" in ch)) return null;
    const old = where.message ? await ch.messages.fetch(where.message).catch(() => null) : null;
    if (old) {
      if (old.content !== text) await old.edit({ content: text, ...NO_PINGS });
      return { channel: ch.id, message: old.id };
    }
    const m = own(await ch.send({ content: text, ...QUIET }));
    await m.pin().catch((e) => log(`limitwatch: pin failed: ${(e as Error).message}`));
    return { channel: ch.id, message: m.id };
  },
  log,
});
/** /blinds buttons: row 1 open/stop/close, row 2 positions (percent open). customId = blind:<action>:<target>. */
function blindsRows(target: string): ActionRowBuilder<ButtonBuilder>[] {
  const b = (action: string, label: string, emoji?: string, style = ButtonStyle.Secondary) => {
    const x = new ButtonBuilder().setCustomId(`${rig.BLINDS_PREFIX}${action}:${target}`.slice(0, 100)).setLabel(label).setStyle(style);
    return emoji ? x.setEmoji(emoji) : x;
  };
  return [
    // The owner's blinds are one-way RTS motors: no position feedback and no % moves, so no position row.
    new ActionRowBuilder<ButtonBuilder>().addComponents(b("open", "Open", "⬆️", ButtonStyle.Primary), b("stop", "Stop", "⏹️"), b("close", "Close", "⬇️", ButtonStyle.Primary), b("my", "My", "⭐")),
  ];
}
/** Provider picked in the first /models dropdown, per channel (memory only; defaults to the current model's provider). */
const modelsProvider = new Map<string, string>();
const modelsPage = new Map<string, number>();
/** /models reply (owner 2026-10-25): two dropdowns. 1) provider, 2) a model of that provider (+ "default"). */
function modelsMenu(channelId: string): { content: string; components: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] } {
  const def = models.defaultModel();
  if (localOmps.has(channelId)) return { content: "📌 This channel is pinned to its own sandboxed model; /models cannot change it.", components: [] };
  if (CONFIG.unrestrictedChannelIds.includes(channelId)) return { content: `📌 This channel is pinned to **${models.UNRESTRICTED_MODEL}** (full tools, no sandbox); /models cannot change it.`, components: [] };
  const cur = modelOverrides.get(channelId);
  const grouped = models.listGrouped();
  // Discord limit: 25 options per select menu. More providers than that: keep the first 25 (catalog order).
  const provs = Object.keys(grouped).filter((id) => grouped[id]?.length).slice(0, 25).map((id) => models.providerMeta(id));
  const pick = modelsProvider.get(channelId) ?? models.providerOf(cur ?? def);
  const prov = provs.some((p) => p.id === pick) ? pick : (provs[0]?.id ?? "anthropic");
  const list = grouped[prov] ?? [];
  const { items, page, totalPages } = models.modelPageSlice(list, modelsPage.get(channelId) ?? 0);
  modelsPage.set(channelId, page);
  const provMenu = new StringSelectMenuBuilder()
    .setCustomId(`${models.PROVIDER_PREFIX}${channelId}`)
    .setPlaceholder("1. Pick a provider")
    .addOptions(provs.map((p) => ({ label: `${p.label} (${grouped[p.id]!.length})`.slice(0, 100), value: p.id, emoji: p.emoji, default: p.id === prov })));
  const modelMenu = new StringSelectMenuBuilder()
    .setCustomId(`${models.PREFIX}${channelId}`)
    .setPlaceholder(totalPages > 1 ? `2. Pick a model (page ${page + 1}/${totalPages})` : "2. Pick a model")
    .addOptions(
      { label: `default (${def})`.slice(0, 100), value: models.DEFAULT_VALUE, default: !cur },
      ...items.map((m) => ({ label: m.slice(0, 100), value: m, default: m === cur, ...(models.modelDescription(m) ? { description: models.modelDescription(m)!.slice(0, 100) } : {}) })),
    );
  const rows: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] = [
    new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(provMenu),
    new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(modelMenu),
  ];
  if (totalPages > 1) {
    rows.push(new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${models.PAGE_PREFIX}${channelId}:prev`).setLabel("◀ Prev").setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
      new ButtonBuilder().setCustomId(`${models.PAGE_PREFIX}${channelId}:info`).setLabel(`Page ${page + 1}/${totalPages} (${list.length} models)`).setStyle(ButtonStyle.Secondary).setDisabled(true),
      new ButtonBuilder().setCustomId(`${models.PAGE_PREFIX}${channelId}:next`).setLabel("Next ▶").setStyle(ButtonStyle.Secondary).setDisabled(page >= totalPages - 1),
    ));
  }
  return {
    content: cur ? `🧠 Model in this channel: **${cur}**` : `🧠 Model in this channel: **${def}** (default)`,
    components: rows,
  };
}
client.on(Events.InteractionCreate, (i) => {
  if (i.isChatInputCommand() && i.commandName === "handoff") {
    void handleHandoffCommand(i).catch((e) => log(`handoff error: ${(e as Error).message}`));
    return;
  }
  if (i.isMessageContextMenuCommand() && i.commandName === HANDOFF_MENU_NAME) {
    void handleHandoffMenu(i).catch((e) => log(`handoff menu error: ${(e as Error).message}`));
    return;
  }
  if (i.isChannelSelectMenu() && i.customId.startsWith(HANDOFF_PREFIX)) {
    void handleHandoffPick(i).catch((e) => log(`handoff pick error: ${(e as Error).message}`));
    return;
  }
  if ((i.isButton() && i.customId.startsWith(FM_REROUTE)) || (i.isStringSelectMenu() && i.customId.startsWith(FM_REROUTE_PICK))) {
    void fmReroute(i).catch((e) => log(`fm-clean: reroute: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(`${SESSION_PREFIX}retry:`)) {
    void handleRetryButton(i).catch((e) => void tapFailed(i, "retry", e, log));
    return;
  }
  if (sessionCmds.owns(i) && (!i.isChatInputCommand() || SESSION_NAMES.has(i.commandName))) {
    sessionCmds.handle(i).catch((e) => log(`session command error: ${(e as Error).message}`));
    return;
  }
  if (i.isStringSelectMenu() && (i.customId.startsWith(voicepick.SET_PREFIX) || i.customId.startsWith(voicepick.HEAR_PREFIX))) {
    handleVoicePick(i).catch((e) => void tapFailed(i, "voice pick", e, log));
    return;
  }
  if (i.isStringSelectMenu() && i.customId.startsWith(models.PROVIDER_PREFIX)) {
    if (i.user.id !== OWNER_ID) return;
    const ch = i.customId.slice(models.PROVIDER_PREFIX.length);
    modelsProvider.set(ch, i.values[0] ?? "anthropic");
    modelsPage.set(ch, 0);
    void i.update(modelsMenu(ch)).catch((e) => log(`models-provider error: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(models.PAGE_PREFIX)) {
    if (i.user.id !== OWNER_ID) return;
    const rest = i.customId.slice(models.PAGE_PREFIX.length);
    const sep = rest.lastIndexOf(":");
    const ch = sep >= 0 ? rest.slice(0, sep) : rest;
    const dir = sep >= 0 ? rest.slice(sep + 1) : "";
    const curPage = modelsPage.get(ch) ?? 0;
    modelsPage.set(ch, dir === "next" ? curPage + 1 : Math.max(0, curPage - 1));
    void i.update(modelsMenu(ch)).catch((e) => log(`models-page error: ${(e as Error).message}`));
    return;
  }
  if (i.isStringSelectMenu() && i.customId.startsWith(models.PREFIX)) {
    if (i.user.id !== OWNER_ID) return;
    const ch = i.customId.slice(models.PREFIX.length);
    const v = i.values[0] ?? models.DEFAULT_VALUE;
    void (async () => {
      if (localOmps.has(ch)) return void (await i.update(modelsMenu(ch)));
      modelOverrides.set(ch, v === models.DEFAULT_VALUE ? null : v);
      log(`/models ${ch}: ${v}`);
      const menu = modelsMenu(ch);
      // RC-7: when clearing a parent/FIRSTMATE channel back to __default__, surface any routed stack threads
      // or child threads that still hold their own explicit model override so the owner is never surprised.
      if (v === models.DEFAULT_VALUE) {
        const stackThreadNames = new Map<string, string>();
        if (ch === FIRSTMATE_CHANNEL_ID) {
          for (const [stackName, threadId] of Object.entries(stackRouter.tracker.threads)) {
            if (threadId) stackThreadNames.set(threadId, `${stackName} stack`);
          }
        }
        const lingering: { id: string; label: string; model: string }[] = [];
        for (const [overrideId, overrideModel] of modelOverrides.entries()) {
          if (overrideId === ch) continue;
          const stackLabel = stackThreadNames.get(overrideId);
          const cached = client.channels.cache.get(overrideId);
          const isChildThread = cached && "parentId" in cached && cached.parentId === ch;
          if (stackLabel || isChildThread) {
            const label = stackLabel ?? (cached && "name" in cached && typeof cached.name === "string" ? `#${cached.name}` : overrideId);
            lingering.push({ id: overrideId, label, model: overrideModel });
          }
        }
        if (lingering.length) {
          turboLog(
            { file: "src/main.ts", fn: "modelsSelectHandler", channelId: ch, label: "models-default-lingering-thread-overrides" },
            "lingeringOverrides",
            lingering,
            `${lingering.length} thread override(s) still active after setting ${ch} to default`,
          );
          const lines = lingering.slice(0, 8).map((o) => `• ${channelMention(o.id, o.label)}: **${o.model}**`);
          const more = lingering.length > 8 ? `\n• …and ${lingering.length - 8} more` : "";
          menu.content = `${menu.content}\n⚠️ Active thread override${lingering.length === 1 ? "" : "s"} still pinned:\n${lines.join("\n")}${more}`.slice(0, 2000);
        }
      }
      await i.update(menu);
    })().catch((e) => log(`models-select error: ${(e as Error).message}`));
    return;
  }
  if (i.isChatInputCommand() && STAT_COMMANDS.some((s) => s.name === i.commandName)) {
    handleStatCommand(i).catch((e) => log(`/${i.commandName} error: ${(e as Error).message}`));
    return;
  }
  if ((i.isButton() || i.isStringSelectMenu()) && i.customId.startsWith(automations.PREFIX)) {
    automations.handleInteraction(i, AUTOMATIONS).catch((e) => log(`automations error: ${(e as Error).message}`));
    return;
  }
  // Card master-queue-collapsible-sections: ▶️ Show all / ◀️ Hide on Master queue (every section) and !status paging.
  if (i.isButton() && isMasterToggleId(i.customId)) {
    if (i.user.id !== OWNER_ID) return void i.reply({ content: "Only the owner can open or fold queue lists.", flags: MessageFlags.Ephemeral }).catch(() => {});
    if (i.customId.startsWith(STATUS_RUN_PREFIX)) {
      const view = parseStatusAction(i.customId);
      if (!view) return void i.deferUpdate().catch(() => {});
      return void i.update({ ...statusReply(view.expanded, view.page), allowedMentions: { parse: [] } }).catch((e) => log(`!status running button: ${(e as Error).message}`));
    }
    if (!masterQueue)
      return void clearStaleButtonTap(i, { notice: "This board moved below: use the buttons on the latest Master queue." });
    const boardIds = masterQueue.boardIds();
    if (!boardIds.size)
      return void i.reply({ content: "Master queue is still loading — try again in a moment.", flags: MessageFlags.Ephemeral }).catch(() => {});
    if (!boardIds.has(i.message.id))
      return void clearStaleButtonTap(i, { notice: "This board moved below: use the buttons on the latest Master queue." });
    const toggle = parseMasterToggle(i.customId);
    if (!toggle) return void i.deferUpdate().catch(() => {});
    void (async () => {
      await i.deferUpdate().catch(() => {});
      await masterQueue.toggleSection(toggle.section, toggle.action);
    })().catch((e) => log(`master queue toggle button: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(AUTOGRIND_PREFIX)) {
    if (i.user.id !== OWNER_ID) return void i.reply({ content: "Only the owner can switch autogrind.", flags: MessageFlags.Ephemeral }).catch(() => {});
    let on: boolean;
    try {
      on = setAutogrind(i.customId.slice(AUTOGRIND_PREFIX.length) === "on", i.user.username);
    } catch (e) {
      // Review finding 9: a flag write error must not crash the interaction listener.
      log(`autogrind button: ${(e as Error).message}`);
      return void i.reply({ content: `❌ Autogrind switch failed: ${(e as Error).message.slice(0, 300)}`, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    log(`autogrind ${on ? "on" : "off"} from the Master queue button (${i.user.username})`);
    void i.reply({ content: on ? "🤖 Autogrind is **on**: free stack slots start the next planned, then backlog card." : "🤖 Autogrind is **off**: nothing starts automatically until you tap 🤖 Autogrind on.", flags: MessageFlags.Ephemeral }).catch(() => {});
    masterQueue?.schedule(0, true);
    return;
  }
  if (i.isButton() && i.customId.startsWith(MAINT_PREFIX)) {
    if (i.user.id !== OWNER_ID) return void i.reply({ content: "Only the owner can pause or resume work.", flags: MessageFlags.Ephemeral }).catch(() => {});
    maintAction(i, i.customId.slice(MAINT_PREFIX.length) === "resume" ? "resume" : "pause", "").catch((e) => log(`maintenance button: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(RSVC_PREFIX)) {
    if (i.user.id !== OWNER_ID) return;
    const svc = i.customId.slice(RSVC_PREFIX.length);
    void (async () => {
      await i.update({ content: `🔄 Restarting **${svc}**…`, components: [] });
      const text = await rig.restartService(svc, REPO_DIR).catch((e) => `❌ ${(e as Error).message.split("\n")[0]}`);
      await i.editReply({ content: text });
      log(`/restart ${svc}: ${text}`);
    })().catch((e) => log(`restart-button error: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(rig.BLINDS_PREFIX)) {
    if (i.user.id !== OWNER_ID) return;
    const [action = "", ...rest] = i.customId.slice(rig.BLINDS_PREFIX.length).split(":");
    const target = rest.join(":");
    void (async () => {
      await i.deferUpdate();
      const head = `${await rig.blinds()}\n🎯 Buttons act on: **${target}**`;
      // Owner 2026-10-15: signals don't always get through the walls, so open/close are sent 3x and checked.
      const reps = action === "open" || action === "close" ? " 3×" : "";
      await i.editReply({ content: `${head}\n⏳ Sending **${action}**${reps} and waiting for the box (~${rig.blindsEta(action)} s)…`, components: [], allowedMentions: { parse: [] } });
      const result = await rig.blindsAct(action, target);
      log(`/blinds ${action} ${target}: ${result}`);
      const note = "\n📻 One-way radio: the box can't see whether a blind moved. If one didn't, press again.";
      await i.editReply({ content: `${head}\n${result}${note}`, components: blindsRows(target), allowedMentions: { parse: [] } });
    })().catch((e) => log(`blinds-button error: ${(e as Error).message}`));
    return;
  }
  if (personalFeed && ((i.isButton() && i.customId.startsWith(PFEED_BUTTON_PREFIX)) || (i.isModalSubmit() && i.customId.startsWith(PFEED_MODAL_PREFIX)))) {
    (i.isButton() ? personalFeed.onButton(i) : personalFeed.onModal(i as ModalSubmitInteraction)).catch((e) => log(`personal-feed error: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(AAR_PREFIX)) {
    aarQueue.onButton(i).catch((e) => void tapFailed(i, "aar-button", e, log));
    return;
  }
  if ((i.isButton() || i.isModalSubmit()) && i.customId.startsWith(CROWN_PREFIX)) {
    (i.isButton() ? crownLogin.onButton(i) : crownLogin.onModal(i as ModalSubmitInteraction)).catch((e) => log(`crown-login error: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(RESUME_PREFIX)) {
    handleResumeButton(i).catch((e) => void tapFailed(i, "resume-button", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(UNDO_PREFIX)) {
    handleUndoButton(i).catch((e) => void tapFailed(i, "undo-button", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(JOBROUTE_PREFIX)) {
    handleJobRouteButton(i).catch((e) => void tapFailed(i, "jobroute-button", e, log));
    return;
  }
  if (i.isButton() && [DUMP_PREFIX, DUMP_OK_PREFIX, DUMP_NO_PREFIX].some((p) => i.customId.startsWith(p))) {
    handleDumpButton(i).catch((e) => void tapFailed(i, "dump-button", e, log));
    return;
  }
  if (i.isButton() && [CARD_DESTROY_PREFIX, CARD_DESTROY_OK_PREFIX, CARD_DESTROY_NO_PREFIX].some((p) => i.customId.startsWith(p))) {
    handleCardDestroyButton(i).catch((e) => void tapFailed(i, "card-destroy-button", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(LOSTOP_PREFIX)) {
    const cid = i.customId.slice(LOSTOP_PREFIX.length);
    const lo = localOmps.get(cid);
    if (i.user.id !== OWNER_ID) void i.reply({ content: "Only the owner can stop a run.", flags: MessageFlags.Ephemeral }).catch(() => {});
    else if (lo?.stop()) void i.reply({ content: "🛑 Stopping. Queued messages run next.", flags: MessageFlags.Ephemeral }).catch(() => {});
    else void clearStaleButtonTap(i, { notice: "Nothing is running." });
    return;
  }
  if (i.isButton() && i.customId.startsWith(CHECK_PREFIX)) {
    handleCheckButton(i).catch((e) => void tapFailed(i, "check-button", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(STOP_PREFIX)) {
    handleStopButton(i).catch((e) => void tapFailed(i, "stop-button", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(QR_PREFIX)) {
    handleQuickReply(i).catch((e) => void tapFailed(i, "quick-reply", e, log));
    return;
  }
  if (i.isModalSubmit() && i.customId.startsWith(QR_MODAL_PREFIX)) {
    handleQuickReplyModal(i).catch((e) => log(`quick-reply modal error: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(SB_PREFIX)) {
    handleScrollback(i).catch((e) => void tapFailed(i, "scrollback", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(JOB_INSPECT_PREFIX)) {
    handleJobInspect(i, i.customId).catch((e) => void tapFailed(i, "job-inspect", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(PANE_STOP_PREFIX)) {
    handlePaneStop(i).catch((e) => void tapFailed(i, "pane-stop", e, log));
    return;
  }
  if (i.isStringSelectMenu() && i.customId.startsWith(STACK_SUBQUEUE_INSPECT_SELECT_PREFIX)) {
    const pick = i.values[0] ?? "";
    handleJobInspect(i, pick).catch((e) => void tapFailed(i, "subqueue-inspect", e, log));
    return;
  }
  if (i.isStringSelectMenu() && i.customId.startsWith(STACK_SUBQUEUE_STOP_SELECT_PREFIX)) {
    const pick = i.values[0] ?? "";
    handlePaneStop(i, pick).catch((e) => void tapFailed(i, "subqueue-stop", e, log));
    return;
  }
  if (i.isModalSubmit() && i.customId.startsWith("askmodal:")) {
    handleAskModal(i).catch((e) => log(`ask-modal error: ${(e as Error).message}`));
    return;
  }
  if (i.isButton() && i.customId.startsWith(ASK_CANCEL_PREFIX)) {
    handleAskCancel(i).catch((e) => void tapFailed(i, "ask-cancel", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(ASK_DELETE_PREFIX)) {
    handleAskDelete(i).catch((e) => void tapFailed(i, "ask-delete", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(ASK_AGAIN_PREFIX)) {
    handleAskAgain(i).catch((e) => void tapFailed(i, "ask-again", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(AUTODEC_SWITCH_PREFIX)) {
    handleAutoSwitch(i).catch((e) => void tapFailed(i, "auto-decide switch", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(AUTODEC_PREFIX)) {
    handleAutoReverse(i).catch((e) => void tapFailed(i, "auto-decide reverse", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(ASK_PREFIX)) {
    handleAskButton(i).catch((e) => void tapFailed(i, "ask-button", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(DENY_PREFIX)) {
    const allowed = buttonAllowed({ userId: i.user.id, ownerId: OWNER_ID, guildId: i.guildId, ownGuildId: GUILD_ID, isDM: !i.inGuild(), messageAuthorId: i.message.author.id, botId: client.user?.id });
    handleDenyPress(i, { allowed, deny: (id, by) => { const r = approvals.deny(id, by, "denied"); if (r === "cancelled") onOwnerStepChanged(); return r; }, row: approvalRow, log }).catch((e) => void tapFailed(i, "deny-button", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(APPROVE_PREFIX)) {
    handleApproveButton(i).catch((e) => void tapFailed(i, "approve-button", e, log));
    return;
  }
  if (i.isButton() && i.customId.startsWith(SPEAK_PREFIX)) {
    handleSpeakButton(i).catch((e) => void tapFailed(i, "speak-button", e, log));
    return;
  }
  if (!i.isButton() || i.customId !== SEND_BUTTON_ID) return;
  handleSendButton(i).catch((e) => {
    log(`firstmate-send error: ${(e as Error).message}`);
    const reply = { content: "Something went wrong. Nothing was sent.", flags: MessageFlags.Ephemeral } as const;
    void (i.deferred || i.replied ? i.editReply(reply.content) : i.reply(reply)).catch(() => {});
  });
});
client.on(Events.ChannelDelete, (ch) => {
  void mirror
    .closeDeleted(ch.id)
    .then(async (r) => {
      if (!r) return;
      const note = {
        closed: `🗑️ Channel for **${r.tab}** was deleted, so its idle Herdr tab was closed.`,
        busy: `⚠️ Channel for **${r.tab}** was deleted, but its agent is working or waiting for input, so the tab stays open. The channel will be recreated.`,
        unknown: `⚠️ Channel for **${r.tab}** was deleted, but I could not read the tab's state, so it stays open. The channel will be recreated.`,
        failed: `⚠️ Channel for **${r.tab}** was deleted, but closing the Herdr tab failed. It stays open.`,
      }[r.result];
      if (alertHeld(DEV_CHANNEL_ID, note)) return;
      const alerts = await privateChannel(DEV_CHANNEL_ID);
      if (alerts) await alerts.send({ content: note, ...NO_PINGS });
    })
    .catch((e) => log(`channel-delete: ${(e as Error).message}`));
});
client.on(Events.ShardDisconnect, (_e, id) => log(`shard ${id} disconnected`));
client.on(Events.ShardResume, (id) => log(`shard ${id} resumed`));
client.on(Events.Error, (e) => log(`client error: ${e.message}`));

const secretDrops = new SecretDrops();
const secretPickups = new SecretPickups();
// Card needsyou-no-dead-links (owner 2026-11-07): a Needs-you card row needs q = an open ask menu, a pending Approve
// button or a waiting secret drop; any other message (alert, progress, instructions) is no owner step.
setOwnerStepSource(() => new Set([...openMenuMsgIds(needsMenuSource.asksFile), ...approvals.pendingMessageIds(), ...secretDrops.waitingMessageIds(), ...secretPickups.waitingMessageIds()]));
// Owner 2026-11-01 (card drop-clears-card): a received or expired drop clears the cards that wait on it.
async function clearDropCards(d: Drop, outcome: "received" | "expired"): Promise<void> {
  if (!d.messageId) return;
  try {
    const { FM_AUTO: _auto, ...base } = process.env;
    const env = { ...base, FM_BY: QUEUED_BY };
    const cmds = dropCardCommands(parseCards(readFileSync(ITEMS_FILE, "utf8")), d.messageId, outcome);
    for (const argv of cmds) await execFileAsync(FM_BIN, argv, { env, timeout: 10_000 }).catch((e: Error) => log(`secret-drop card: fm ${argv.slice(0, 2).join(" ")} failed: ${e.message.slice(0, 200)}`));
    if (cmds.length) {
      log(`secret-drop: ${outcome} "${d.name}" → cleared ${new Set(cmds.map((c) => c[1])).size} card(s)`);
      needsYou?.schedule(1_000);
    }
  } catch (e) {
    log(`secret-drop card update failed: ${(e as Error).message}`);
  }
}
/**
 * Owner 2026-11-09: a used or expired secret form leaves no dead button behind. Used: the form message becomes the
 * one-line receipt (no button, no second message). Expired or replaced by a newer form: the form message is deleted.
 */
/**
 * Owner 2026-11-09: drops live only in memory, so a bot restart kills every open form link. The form messages are
 * listed in a small state file; on the next start the bot deletes the ones left over (their links no longer work).
 */
const SECRET_FORMS_FILE = join(STATE_DIR, "secret-forms.json");
client.once(Events.ClientReady, () => {
  void deleteLeftoverSecretForms(SECRET_FORMS_FILE, async (f) => {
    const ch = await privateChannel(f.channelId);
    if (!ch) return false;
    // A message already gone counts as deleted; archived threads are reopened; any other failure stays for buttonJanitor.
    return editReopening(
      ch.isThread() ? ch : {},
      () =>
        ch.messages.delete(f.messageId).catch((e: unknown) => {
          if (goneOrRetry(e) === "gone") return;
          throw e;
        }),
      (m) => log(`secret-drop leftover delete ${f.messageId}: ${m}`),
    );
  }, log);
});
const pickupEditQueue = createPickupEditQueue();
function enqueuePickupEdit(id: string, fn: () => Promise<void>): void {
  void pickupEditQueue.enqueue(id, fn);
}
const pickupMessageDeps = () => ({
  secretFormsFile: SECRET_FORMS_FILE,
  secretDropOrigin: SECRET_DROP_ORIGIN,
  privateChannel,
  log,
});
async function finishDropMessage(d: Drop, outcome: "received" | "expired"): Promise<boolean> {
  return finishDropMessageImpl(d, outcome, pickupMessageDeps());
}
async function updatePickupCopiedMessage(p: CopiedPickupRef): Promise<void> {
  return updatePickupCopiedMessageImpl(p, pickupMessageDeps());
}
async function finishPickupMessage(p: PickupMessageRef, outcome: "cleared" | "expired"): Promise<void> {
  return finishPickupMessageImpl(p, outcome, pickupMessageDeps());
}
secretDrops.onExpired = (d) => {
  onOwnerStepChanged();
  void clearDropCards(d, "expired");
  void finishDropMessage(d, "expired");
};
secretPickups.onExpired = (p) => {
  onOwnerStepChanged();
  enqueuePickupEdit(p.id, () => finishPickupMessage(p, "expired"));
};
setInterval(() => { secretDrops.sweep(); secretPickups.sweep(); }, 60_000).unref?.();
/** Tailnet origin of the secret form (same host as the dashboard: tailnet-only HTTPS, not the Funnel port). */
const SECRET_DROP_ORIGIN = (() => {
  try {
    return DASHBOARD_BASE_URL ? new URL(DASHBOARD_BASE_URL).origin : "";
  } catch {
    return "";
  }
})();
const mirrorChannel = (ref: string) => {
  const e = mirror.entries.find((x) => !x.archived && (x.channelId === ref || x.name === ref));
  return e ? { id: e.channelId, name: e.name } : null;
};
// Card egm-visuals-gate: load the picture rule file at start (/health egmPicture.rulesLoaded).
primePictureRules(log);
let sdServer: Bun.Server<undefined> | null = null;
let scServer: Bun.Server<undefined> | null = null;
const expectedServeMounts: ExpectedServeMount[] = [];
const serveBindFailures: string[] = [];
let tailscaleServeCheck: ServeHealthSummary = { status: "pending", checkedAt: null, mounts: [], driftedMounts: [] };
let serveCheckAbort: AbortController | null = null;
const httpDeps: Parameters<typeof startHttp>[0] = {
  observability: { hub: turboHub, registry: getBotRegistry() },
  feedFlush: personalFeed ? () => void personalFeed.wake() : undefined,
  aarQueue: {
    list: (status) => aarQueue.list(status),
    counts: () => aarQueue.counts(),
    sync: () => aarQueue.sync(),
    approve: (id, by) => aarQueue.approve(id, by),
    reject: (id, by, note) => aarQueue.reject(id, by, note),
  },
  // Card autogrind-auto-decider: /post `decided` (a session decided a non-gate question itself).
  postDecision: (channelId, d, card) => postSessionDecision(channelId, d, card),
  isPrivateChannel: async (id) => {
    if (!PFEED_CFG) return false;
    const priv = [PFEED_CFG.emailChannelId, PFEED_CFG.calendarChannelId];
    if (priv.includes(id)) return true;
    const ch = await client.channels.fetch(id).catch(() => null);
    return !!ch && "parentId" in ch && !!ch.parentId && priv.includes(ch.parentId);
  },
  health: () => ({ live: LIVE_BUILD, ready: client.isReady(), voice: voicechat.active, boards: boardTimers.size + boardInflight, approvals: activeButtonRuns(), drain: queue.drainInfo(), restoring: savedJobs.toRestore().length, stacks: stackRouter.tracker.status(), ...queue.status(), finishing: queue.status().finishing + fastGates.size, egmPicture: { ...pictureStats, off: pictureGateOff() }, tailscaleServers: { secretDrop: !!sdServer, shortcut: !!scServer }, tailscaleServeCheck }),
  // Card egm-visuals-gate: /post uploads = the checked `files` plus, in trusted mode, the 📎 attach files (sendText).
  pictureCheck: (o) => pictureCheck({ route: "post", ...o, files: [...o.files, ...(trusted() ? extractAttachments(o.text).files.map((f) => f.path) : [])] }, log),
  incident: startTriage,
  drain: (on, ttlMs) => {
    const was = queue.draining();
    const effectiveTtl = ttlMs ?? DRAIN_TTL_DEFAULT_MS;
    const r = queue.drain(on ? effectiveTtl : 0);
    if (r.draining !== was) {
      queueOrchestratorActor.send(
        r.draining
          ? { type: "DRAIN_START", reason: "http-drain", ttlMs: effectiveTtl, expiresAt: Date.now() + effectiveTtl }
          : { type: "DRAIN_CLEAR" },
      );
      log(`drain ${r.draining ? "on: new jobs wait for the restart" : "off"}`);
      for (const ch of queueBoards.keys()) void editBoard(ch, "");
    }
    return r;
  },
  resolveExtra: mirrorChannel,
  askReroute: ({ targetId, ...who }) =>
    targetId === FIRSTMATE_CHANNEL_ID ? jobAskChannel(who, { byJob: (t) => mirror.byJob(t)?.channelId, cards: mirror.cards(), threads: stackRouter.tracker.threads, firstmateId: FIRSTMATE_CHANNEL_ID }) : null,
  holdAlert: alertHeld,
  post: async (channelId, text, files = [], opts) => {
    if (!client.isReady()) throw new Error("gateway not ready");
    // Configured, alert, mirrored, or any raw id the guild check below accepts (job channels in stack categories).
    const ch = await privateChannel(channelId);
    if (!ch) throw new Error("channel not sendable");
    // Owner 2026-10-23: `replyTo` (the owner's request) makes the post and its menus Discord replies to it.
    let replyTo: Message | undefined;
    if (opts?.replyTo) {
      replyTo = ("messages" in ch ? await ch.messages.fetch(opts.replyTo).catch(() => null) : null) ?? undefined;
      if (!replyTo) throw new Error("replyTo message not found in that channel");
    }
    if (opts?.copy) {
      // Owner 2026-10-19: a copy-ready message holds ONLY the text to copy (privacy filter still applies).
      const out = prepareCopy(text);
      if ("error" in out) throw new Error(out.error);
      if (Object.keys(out.hits).length) log(`redacted outbound (copy): ${JSON.stringify(out.hits)}`);
      // SuppressEmbeds: no link preview card under the copy text.
      const m = own(await ch.send({ content: out.content, flags: MessageFlags.SuppressEmbeds, ...NO_PINGS }));
      return postResult({ messages: [m], asks: [] });
    }
    // Owner 2026-10-22: alert channels get no dashboard tail; trading channels link tickers to Vertex.
    const alert = !!ALERT_CHANNELS[channelId];
    const chName = (ch as { name?: string }).name;
    if (isTradingChannel(channelId, [ALERT_CHANNELS[channelId]?.name, CHANNELS[channelId]?.name, chName])) text = linkTickers(text, CONFIG.vertexAppUrl);
    const sink: SendSink = { messages: [], asks: [], ...(opts?.card ? { card: opts.card } : {}) };
    // Card discord-report-image-inline: tailnet /reports image links do not render in Discord; upload them too.
    const imgs = reportImageFiles(text, { skip: files.map((f) => f.path), max: Math.min(4, Math.max(0, 10 - files.length)) });
    if (imgs.length) files = [...files, ...imgs];
    await sendText(ch, text, undefined, replyTo, false, undefined, undefined, files, undefined, undefined, undefined, undefined, alert, sink);
    if (opts?.card) for (const a of sink.asks) asks.setCard(a.setId, opts.card);
    if (channelId === DEV_CHANNEL_ID && DAILY_AAR_POST_RE.test(text)) {
      void aarQueue.sync().catch((e: Error) => log(`aar-queue sync after post: ${e.message}`));
    }
    return postResult(sink);
  },
  messages: async (channelId, limit, before) => {
    if (!client.isReady()) throw new Error("gateway not ready");
    const ch = await privateChannel(channelId);
    if (!ch || !("messages" in ch)) return null;
    const got = await ch.messages.fetch({ limit, ...(before ? { before } : {}) });
    const clean = (s: string) => redactKnownSecrets(redact(s).text).text;
    return [...got.values()].map((m) => ({
      id: m.id,
      url: m.url,
      ts: m.createdAt.toISOString(),
      author: m.member?.displayName ?? m.author.globalName ?? m.author.username,
      bot: m.author.bot,
      content: clean(m.content),
      attachments: [...m.attachments.values()].map((a) => a.name),
      buttons: hasLiveButtons(m), // card deny-button: a denied menu keeps its buttons, all disabled
      ...(m.reference?.messageId ? { replyTo: m.reference.messageId } : {}),
    }));
  },
  asks: (channelId) => asks.openSets(channelId).map((s) => ({
    setId: s.setId,
    channelId: s.channelId,
    createdAt: s.createdAt,
    questions: s.questions.map((q, qi) => {
      const mid = s.messageIds?.[String(qi)];
      return { id: q.id, question: q.question, answered: !!s.answers[q.id]?.length, url: mid ? `https://discord.com/channels/${GUILD_ID}/${s.channelId}/${mid}` : null };
    }),
  })),
  secretDrop: async (o) => {
    if (!client.isReady()) throw new Error("gateway not ready");
    if (!SECRET_DROP_ORIGIN || !sdServer) return { error: "secret drop is not available (no dashboardUrl or the form server did not start)" };
    const channelId = o.channelId ?? AUTH_DROPS_CHANNEL_ID;
    const ch = await privateChannel(channelId);
    if (!ch) return { error: "channel not sendable" };
    const { pane, card, machine, ...req } = o;
    const d = secretDrops.create({ ...req, channelId });
    if ("error" in d) return d;
    const url = `${SECRET_DROP_ORIGIN}${SECRET_DROP_PATH}/${d.id}`;
    const mins = Math.round((d.expiresAt - Date.now()) / 60_000);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(`Open the secret form (${mins} min)`).setEmoji("🔐").setURL(url));
    // Owner 2026-10-23: the value never goes through Discord; this message holds only the one-time link.
    const m = own(await ch.send({ content: `🔐 **Secret needed: ${d.name}.** Tap the button and paste it there (tailnet only, works once). It is saved on the rig as a 0600 file; do not paste it in Discord.`, components: [row], ...NO_PINGS }));
    secretDrops.setMessage(d.id, m.id);
    if (channelId === AUTH_DROPS_CHANNEL_ID && authPosters.record([m.id], { pane, card, machine })) log(`auth-drops: poster of form ${m.id}: ${pane ?? "-"} ${card ?? "-"}`);
    addSecretForm(SECRET_FORMS_FILE, { channelId, messageId: m.id }, log);
    for (const old of secretDrops.supersede(d.name, channelId, d.id)) {
      void clearDropCards(old, "expired");
      void finishDropMessage(old, "expired");
    }
    onOwnerStepChanged();
    ownerNtfy(`secret:${d.id}`, "authentication", `Secret needed: ${d.name}\n\n- Channel: #auth-drops`, m.url, { log });

    log(`secret-drop: link for "${d.name}" → ${d.dest} (expires in ${mins} min)`);
    return { id: d.id, url, expiresAt: d.expiresAt, message: m.url };
  },
  secretDropStatus: (id) => secretDrops.status(id),
  secretPickup: async (o) => {
    if (!client.isReady()) throw new Error("gateway not ready");
    if (!SECRET_DROP_ORIGIN || !sdServer) return { error: "secret pickup is not available (no dashboardUrl or the server did not start)" };
    const channelId = o.channelId ?? AUTH_DROPS_CHANNEL_ID;
    const ch = await privateChannel(channelId);
    if (!ch) return { error: "channel not sendable" };
    const { pane, card, machine, ...req } = o;
    const p = secretPickups.create({ ...req, channelId });
    if ("error" in p) return p;
    const url = `${SECRET_DROP_ORIGIN}${SECRET_DROP_PATH}/pickup/${p.id}`;
    const mins = Math.max(1, Math.round((p.expiresAt - Date.now()) / 60_000));
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(`Open copy page (${mins} min)`).setEmoji("🔐").setURL(url));
    const emailPart = p.email ? ` (Account: **${p.email}**)` : "";
    const notePart = p.note ? `\n⚠️ ${p.note}` : "";
    let m;
    try {
      const expTs = Math.floor(p.expiresAt / 1000);
      m = own(await ch.send({ content: `🔐 **Secret ready to copy: ${p.name}**${emailPart}\nTailnet pickup (reusable until <t:${expTs}:t>, or tap Clear now): ${url}${notePart}`, components: [row], ...NO_PINGS }));
    } catch (e) {
      secretPickups.discard(p.id);
      throw e;
    }
    secretPickups.setMessage(p.id, m.id);
    if (channelId === AUTH_DROPS_CHANNEL_ID && authPosters.record([m.id], { pane, card, machine })) log(`auth-drops: poster of pickup ${m.id}: ${pane ?? "-"} ${card ?? "-"}`);
    addSecretForm(SECRET_FORMS_FILE, { channelId, messageId: m.id }, log);
    ownerNtfy(`pickup:${p.id}`, "authentication", `Secret ready to copy: ${p.name}\n\n- Channel: #auth-drops`, m.url, { log });

    log(`secret-pickup: link for "${p.name}" (${p.chars} chars, expires in ${mins} min)`);
    return { id: p.id, url, expiresAt: p.expiresAt, message: m.url };
  },
  secretPickupStatus: (id) => secretPickups.status(id),
  // Live run feed (card agenttrail-run-feed): worker tool events from POST /hook. Card agenttrail-file-claims: every
  // written path is also pinned to the card in filewrites.json (fm_coord auto claims, fm-coord collision warning).
  hook: (e) => {
    const entry = onHook(FM_DIR, process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json"), e);
    mirror.ingestHook(e);
    return entry;
  },
  // Owner 2026-10-28 (card stack-catalog): never a terminal job without a Stop control. fm-spawn calls this when the
  // pane got no mirrored channel in time (category full, rate limit): post in the stack thread + alert FIRSTMATE.
  stackJob: async (o) => {
    if (!client.isReady()) throw new Error("gateway not ready");
    const s = stackRouter.stack(o.stack);
    if (!s) return { error: `unknown stack ${o.stack} (add it with scripts/stack-add.ts)` };
    const parent = FIRSTMATE_CHANNEL_ID ? await client.channels.fetch(FIRSTMATE_CHANNEL_ID).catch(() => null) : null;
    if (!parent || parent.type !== ChannelType.GuildText) return { error: "FIRSTMATE channel not available" };
    const t = await stackRouter.thread(parent, s);
    const components = o.pane ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(paneStopId({ machine: o.machine, paneId: o.pane })).setLabel("Stop").setEmoji("❌").setStyle(ButtonStyle.Danger))] : [];
    const content = prepareOutbound(o.text).messages[0]?.content.slice(0, 2000) ?? "";
    const m = own(await t.send({ content, components, ...QUIET }));
    // The alert is not silent: the owner must learn that this job has no channel of its own.
    const alert = `⚠️ ${o.alert || `A terminal job${o.pane ? ` (pane \`${o.pane}\`)` : ""} has no Discord channel.`} Posted in the ${s.emoji} ${s.name} stack: ${m.url}`;
    // The thread post already happened: an alert failure must not make fm-spawn retry (and post the job again).
    const a = await parent.send({ content: prepareOutbound(alert).messages[0]?.content.slice(0, 2000) ?? alert, components, ...NO_PINGS }).then(own, (e: Error) => {
      log(`stack-job: FIRSTMATE alert failed: ${e.message}`);
      return null;
    });
    if (o.pane) {
      const now = Date.now();
      const tracked: StackJobRecord[] = [{ channelId: t.id, messageId: m.id, machine: o.machine, paneId: o.pane, createdAt: now }];
      if (a) tracked.push({ channelId: parent.id, messageId: a.id, machine: o.machine, paneId: o.pane, createdAt: now });
      addStackJobs(STACK_JOBS_FILE, tracked, log);
    }
    log(`stack-job: ${o.stack} pane ${o.pane ?? "-"} -> thread ${t.id} (${m.id}); FIRSTMATE alert ${a?.id ?? "FAILED"}`);
    return { url: m.url, thread: t.id, ...(a ? { alert: a.url } : {}) };
  },
  mirrorEnsure: async (pane) => {
    const existing = mirror.byJob(pane);
    if (existing && !existing.archived && !existing.threadOnly) {
      return { ok: true, channelId: existing.channelId, threadOnly: false, synced: false, pausedUntil: mirror.createPausedUntil };
    }
    let synced = false;
    if (Date.now() >= mirror.createPausedUntil) {
      await mirror.sync();
      synced = true;
    }
    const after = mirror.byJob(pane);
    const live = after && !after.archived ? after : undefined;
    if (live) void syncJobStarts().catch((e) => log(`jobstart sync: ${(e as Error).message}`));
    return {
      ok: Boolean(live && !live.threadOnly),
      channelId: live?.channelId ?? null,
      threadOnly: Boolean(live?.threadOnly),
      synced,
      pausedUntil: mirror.createPausedUntil,
    };
  },
  sweepPointers: (apply) => sweepPointerMessages(apply),
  recommendDeny: (id, reason) => recommendDeny(id, reason),
  notePoster: (channelId, messageIds, who) => {
    if (channelId !== AUTH_DROPS_CHANNEL_ID) return;
    const n = authPosters.record(messageIds, who);
    if (n) log(`auth-drops: poster of ${n} message(s): ${who.pane ?? "-"} ${who.card ?? "-"}`);
  },
  closeAsks: (setIds, reason) => {
    const done = asks.close(setIds, reason === "asked-again" ? "asked-again" : "closed");
    if (done.length) {
      log(`asks closed by request (${reason}): ${done.join(", ")}`);
      onOwnerStepChanged();
    }
    // Marked before any edit starts, so stripClosedMenus below leaves those messages to the move.
    const open = asks.openSets();
    const moves = done.flatMap((id) => {
      const c = asks.closedSet(id);
      return c ? closeMoves(c, open).filter((m) => stillMovable(c, m.messageId)) : [];
    });
    for (const m of moves) asks.markMoved(m.setId, m.messageId, menuUrl(GUILD_ID, m.to.channelId, m.to.messageId));
    // Card ux-button-janitor: the closed sets' menus lose their buttons now (they were left live before).
    void (async () => {
      for (const m of moves) await editMovedMenu(m, menuUrl(GUILD_ID, m.to.channelId, m.to.messageId));
      // Card discord-closed-menu-reply (owner 2026-11-19): a job closed its own e2e/test menu seconds after posting it in
      // the owner's thread; he saw options with no buttons and typed "1". A never-answered test menu is deleted instead.
      // Only a menu closed within 30 min of posting and never answered (a real long-open question is never deleted).
      const tests = TEST_CLOSE_REASON.test(reason ?? "") ? done.filter((id) => { const c = asks.closedSet(id); return c && !c.answered && c.closedAt - c.createdAt <= 30 * 60_000; }) : [];
      for (const id of tests) await deleteClosedMenu(id);
      await stripClosedMenus(done.filter((id) => !tests.includes(id)), reason === "asked-again" ? "-# ⌛ Closed: asked again later." : JANITOR_LINES.ask);
    })().catch((e: Error) => log(`asks/close menu edit: ${e.message}`));
    return done;
  },
};
const server = startHttp(httpDeps);
// Card bwrap-loopback-filter: sandboxed jobs reach the bot only through this restricted listener (pasta maps their
// 127.0.0.1:47821 here); a failed bind must not stop the bot.
let sandboxServer: Bun.Server<undefined> | null = null;
try {
  sandboxServer = startHttp(httpDeps, SANDBOX_HTTP_PORT, { sandbox: true });
} catch (e) {
  log(`sandbox http listener failed: ${(e as Error).message}`);
}

/**
 * Owner 2026-10-23 (Discord UX item 4): post ask blocks and 📎 attach lines from earlier answers of the run that
 * the final answer (the only one in stdout) does not carry. Flag a final answer that points at a menu that is
 * not there.
 */
async function postEarlierExtras(target: SendableChannels, res: RunResult, replyTo: Message): Promise<Message | undefined> {
  if (!res.sessionFile || !res.startedAt) return undefined;
  const extra = earlierExtras(await runAnswers(res.sessionFile, res.startedAt), res.stdout);
  let last: Message | undefined;
  if (extra) {
    log(`earlier answer extras: ask=${extra.ask} files=${extra.files} (posted after the final answer)`);
    last = await sendText(target, extra.text, undefined, replyTo, false, undefined, undefined, [], undefined, undefined, undefined, undefined, true);
  }
  // Card fm-asks-never-in-firstmate (review F7): a FIRSTMATE menu open in the questions channel counts as open here.
  const menuOpenHere = asks.openSets().some((s) => s.channelId === target.id || s.relay?.channelId === target.id);
  if (!extra?.ask && !extractAsk(res.stdout).questions && claimsMissingMenu(res.stdout, menuOpenHere)) {
    log("final answer points at a menu, but none is open in this channel");
    last = own(await target.send({ content: "⚠️ This answer refers to a menu, but no question menu is open in this channel. Reply in text, or ask the agent to post the menu again.", ...QUIET }));
  }
  return last;
}

/** /post reply body (owner 2026-10-23, Discord UX item 1). */
function postResult(sink: SendSink): PostResult {
  return formatPostResult(sink, STILL_OPEN_HINT);
}
log(`http listening on http://${server.hostname}:${server.port}`);
// Owner 2026-10-23 (Discord UX item 2): one-time secret form, tailnet-only via `tailscale serve` path /secret-drop.
try {
  const sdListen = defaultSecretDropListen();
  sdServer = startSecretDropServer({
    drops: secretDrops,
    pickups: secretPickups,
    onCopied: (p) => {
      enqueuePickupEdit(p.id, () => updatePickupCopiedMessage(p));
    },
    onCleared: (p) => {
      onOwnerStepChanged();
      enqueuePickupEdit(p.id, () => finishPickupMessage(p, "cleared"));
    },
    log,
    onReceived: (d) => {
      onOwnerStepChanged();
      void clearDropCards(d, "received");
      if (!d.channelId) return;
      // The form message turns into the receipt; only if that edit fails is a separate receipt posted.
      void finishDropMessage(d, "received").then(async (ok) => {
        if (ok) return;
        const ch = await privateChannel(d.channelId!).catch(() => null);
        await ch?.send({ content: `🔐 Received **${d.name}** (${d.chars} characters). Saved on the rig (0600).`, ...QUIET }).catch((e) => log(`secret-drop notice: ${(e as Error).message}`));
      });
    },
  }, sdListen);
  expectedServeMounts.push({ mount: SECRET_DROP_PATH, socketPath: sdListen.unix });
  log(`secret-drop listening on ${serveEndpointLabel(sdListen, sdServer)}`);
} catch (e) {
  serveBindFailures.push(SECRET_DROP_PATH);
  log(`secret-drop server not started: ${(e as Error).message}`); // the bot keeps running without it
}
// Owner 2026-10-15: iOS Shortcut → FIRSTMATE (tailnet-only via `tailscale serve`; see src/shortcut.ts).
if (shortcutConfigured()) {
  try {
    const scListen = defaultShortcutListen();
    scServer = startShortcutServer({
      log,
      transcribe: transcribeFile,
      // Card trace-page-start-button: the trace page ▶️ Start button (fm-autogrind --start-now prints one JSON line).
      cardStart: async (card, approve, options) => {
        const argv = [
          join(import.meta.dir, "..", "scripts", "fm-autogrind"),
          "--start-now",
          card,
          ...(approve?.length ? ["--approve", approve.join(",")] : []),
          ...(options?.arm ? ["--arm"] : []),
          ...(options?.disarm ? ["--disarm"] : []),
        ];
        const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
        const kill = setTimeout(() => p.kill(), 280_000);
        const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]).finally(() => clearTimeout(kill));
        const line = out.trim().split("\n").pop() ?? "";
        try {
          return JSON.parse(line);
        } catch {
          return { result: "failed", card, why: `fm-autogrind exit ${p.exitCode}: ${line.slice(0, 200)}` };
        }
      },
      // Card fm-card-destroy: the dashboard & unblock page 🗑️ Destroy button.
      cardDestroy: (card, reason) => runFmDestroy(card, reason || "Destroyed from dashboard"),
      // Card dash-ask-discord-and-force-start-ux: dashboard "Ask me in Discord" button posts a real ask menu.
      cardAsk: createCardAskHandler({
        guildId: GUILD_ID,
        firstmateChannelId: FIRSTMATE_CHANNEL_ID,
        openAsks: () => asks.openSets(),
        resolveChannel: (card) => httpDeps.askReroute?.({ targetId: FIRSTMATE_CHANNEL_ID, card }) ?? null,
        postAsk: async (channelId, text, files, card) => {
          if (!client.isReady()) throw new Error("gateway not ready");
          const ch = await privateChannel(channelId);
          if (!ch) throw new Error("channel not sendable");
          const sink: SendSink = { messages: [], asks: [], card, allowReask: true };
          await sendText(ch, text, undefined, undefined, false, undefined, undefined, files, undefined, undefined, undefined, undefined, false, sink);
          for (const a of sink.asks) asks.setCard(a.setId, card);
          return postResult(sink);
        },
        onOwnerStepChanged,
        log,
      }),
      submit: async (text, _via, voice) => {
        if (!client.isReady()) throw new Error("gateway not ready");
        const target = await privateChannel(VOICE_FALLBACK_CHANNEL_ID); // #rig-github-firstmate
        if (!target) throw new Error("FIRSTMATE channel not sendable");
        const note = await target.send({ content: `${voice ? "📱🎙️" : "📱"} from **Shortcut**: ${text.replace(/[*_`]/g, "").slice(0, 1800)}`, ...QUIET });
        // The note carries the owner's own words: "Jeff" in recent context, and a 📋 Routed row (card mq-routed-list-gaps).
        relayAuthors.set(note.id, OWNER_ID);
        if (relayAuthors.size > 500) relayAuthors.delete(relayAuthors.keys().next().value!);
        if (shouldRecordOwnerPrompt({ authorId: OWNER_ID, ownerId: OWNER_ID, relayedOwner: true, text })) {
          recordOwnerPrompt(
            {
              id: note.id,
              aliases: [note.id],
              at: note.createdTimestamp || Date.now(),
              origin: "shortcut",
              sourceChannelId: target.id,
              sourceChannelName: promptChannelName(target.id, "👷-firstmate"),
              sourceUrl: note.url,
              text,
              voice: Boolean(voice),
              ...(isolatedTag(models.resolveOverride(modelOverrides, target.id, null)) ? { noSummarize: true } : {}),
            },
            target.id === FIRSTMATE_CHANNEL_ID,
          );
        }
        void handle(note, { authorId: OWNER_ID, text }).catch((e) => log(`shortcut handle: ${(e as Error).message}`));
        await new Promise((r) => setTimeout(r, 300)); // let it enqueue
        const busy = queue.status().running.some((r) => jobKeys.get(r.id) === target.id);
        return { position: busy ? waitingFor(target.id).length + 1 : 1 };
      },
    }, scListen);
    expectedServeMounts.push({ mount: SHORTCUT_PATH, socketPath: scListen.unix });
    log(`shortcut listening on ${serveEndpointLabel(scListen, scServer)}`);
  } catch (e) {
    serveBindFailures.push(SHORTCUT_PATH);
    log(`shortcut server not started: ${(e as Error).message}`); // the bot keeps running without it
  }
}

// Card tailscale-serve-socket-drift-check: verify tailscale serve :443 maps active Unix sockets on startup.
const SERVE_ALERT_STATE_FILE = join(STATE_DIR, "tailscale-serve-alert.json");
client.once(Events.ClientReady, () => {
  if (shuttingDown) return;
  const ac = new AbortController();
  serveCheckAbort = ac;
  void (async () => {
    await reportServeBindState({
      failedMounts: serveBindFailures,
      activeMounts: expectedServeMounts.map((m) => m.mount),
      stateFile: SERVE_ALERT_STATE_FILE,
      alert: (text) => sendOpsAlertConfirmed(text),
      log,
    });
    if (shuttingDown || ac.signal.aborted) return;
    const res = await runTailscaleServeStartupCheck({
      expected: expectedServeMounts,
      stateFile: SERVE_ALERT_STATE_FILE,
      alert: (text) => sendOpsAlertConfirmed(text),
      log,
      signal: ac.signal,
    });
    if (res) tailscaleServeCheck = toServeHealthSummary(res);
  })()
    .catch((e) => log(`tailscale-serve startup check error: ${(e as Error).message}`))
    .finally(() => {
      if (serveCheckAbort === ac) serveCheckAbort = null;
    });
});

const shutdown = (sig: string) => {
  log(`${sig}: shutting down`);
  // Card sma-bot-lost-turns: save the running and waiting jobs as they are now; systemd also stops the omp children,
  // and their ends must neither erase the records nor post a false ❌ answer.
  shuttingDown = true;
  serveCheckAbort?.abort();
  const st = queue.status();
  saveQueueState(STATE_DIR, savedJobs.freeze(queue.peekNextId(), [...st.running, ...st.queued]));
  ownerPrompts.flush();
  botMachines.stopAll();
  server.stop(true);
  sandboxServer?.stop(true);
  sdServer?.stop(true);
  scServer?.stop(true);
  voicechat.leave();
  warmCall.close();
  warmText.close();
  void client.destroy().finally(() => process.exit(0));
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// A missing or incomplete config.json would give a bot that ignores every message without an error.
if (!OWNER_ID || !GUILD_ID || Object.keys(CHANNELS).length === 0) {
  log(`config incomplete: ownerId, guildId and channels are required in ${CONFIG_FILE} (see config.example.json)`);
  process.exit(1);
}
// Card discord-config-hot-reload (2026-11-03): a channel added to config.json routes without a restart.
// watchFile polls the path, so it also sees editors that replace the file by rename.
watchFile(CONFIG_FILE, { interval: 3000, persistent: false }, (cur, prev) => {
  if (cur.mtimeMs === prev.mtimeMs) return;
  const r = reloadChannels(CONFIG_FILE);
  if (!r.ok) log(`config reload: kept the old channels map (${r.error})`);
  else if (r.added.length || r.removed.length || r.changed.length) log(`config reload: channels added=[${r.added.join(",")}] removed=[${r.removed.join(",")}] changed=[${r.changed.join(",")}]; now ${Object.keys(CHANNELS).length} routed`);
});
await client.login(loadToken());

/** Owner 2026-11-03 (card context-meter): "· ctx 83%" after the model in the reply footer. */
function withCtx(model: string | undefined, file?: string): string | undefined {
  return model && file ? model + ctxSuffix(ctxOfFile(file)) : model;
}

