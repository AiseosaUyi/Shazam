import type { ModelMessage } from 'ai';
import type { User } from '@/lib/types';
import { RunsRepo, type AgentRun, type RunAgent, type RunOptions } from './repo';
import { runCodeTask, runCoworkTask, eventRecorder } from './execute';
import { BridgeOfflineError } from '@/lib/bridge/repo';
import { isRetryableModelError } from '@/lib/agent/fallback';
import { errMessage } from '@/lib/errors';
import { modelStats, suggestModel } from './estimate';
import { buildReport, formatPartial, formatResult, mergeRecords, promptAsksForChanges, remainingTodos } from './report';

/**
 * Background runs outlive one serverless invocation. The function hosting a run is killed
 * after ~13 min (maxDuration 800s), and one slow step on a local model can take minutes, so:
 * - after every step the conversation is saved (checkpoint);
 * - no new step starts after SEGMENT_MS; the run pauses and a fresh invocation
 *   (/api/v1/runs/resume, kicked immediately and polled by cron every 5 minutes) continues it;
 * - the run holds a lease while an invocation owns it, so a run whose invocation died is
 *   found and resumed instead of showing "running" forever.
 */
/** 450s + the slowest local step (240s + 90s retry) still ends before the 800s function limit. */
export const SEGMENT_MS = Number(process.env.SHAZAM_RUN_SEGMENT_MS || 450_000);
/** A little longer than a function may live, so an expired lease means the owner is gone. */
export const LEASE_MS = 840_000;
/** Steps a background run may take in total (across resumed segments). */
export const DEFAULT_RUN_STEPS = Number(process.env.SHAZAM_RUN_MAX_STEPS || 120);
/** A code run that has made no edit after this many segments (0-based index of the last one) is stopped. */
export const EARLY_ABORT_SEGMENT = 1;
export const MAX_SEGMENTS = Number(process.env.SHAZAM_RUN_MAX_SEGMENTS || 8);
const APP_URL = process.env.APP_URL || 'https://arcwork-ai.vercel.app';

export interface ExecuteRunOptions {
  history?: ModelMessage[];
  timezone?: string;
  pinnedModel?: string | null;
  maxSteps?: number;
}

/** Runs one segment of an agent task and records progress/results on the run row. */
export async function executeRun(user: User, run: AgentRun, opts: ExecuteRunOptions = {}, runs = new RunsRepo()): Promise<void> {
  const started = Date.now();
  const options: RunOptions = {
    ...run.options,
    ...(opts.pinnedModel !== undefined ? { pinnedModel: opts.pinnedModel } : {}),
    ...(opts.timezone ? { timezone: opts.timezone } : {}),
    ...(opts.maxSteps ? { maxSteps: opts.maxSteps } : {}),
  };
  if (run.segment === 0) await runs.saveOptions(user.id, run.id, options);
  const rec = eventRecorder(run.id, user.id, runs, run.events);
  await runs.setLease(user.id, run.id, new Date(started + LEASE_MS).toISOString());
  await runs.update(user.id, run.id, { status: 'running' });

  const resumeMessages = run.checkpoint?.length ? (run.checkpoint as ModelMessage[]) : undefined;
  // Runs resume across time segments, so the step budget can fit real multi-file work.
  const totalSteps = options.maxSteps ?? DEFAULT_RUN_STEPS;
  const stepsLeft = Math.max(1, totalSteps - (options.stepsUsed || 0));
  const resumable = {
    resumeMessages,
    deadline: started + SEGMENT_MS,
    onCheckpoint: (messages: ModelMessage[]) => runs.saveCheckpoint(user.id, run.id, messages).catch(() => {}),
  };

  // A Stop from the UI sets status 'cancelled' in the database; watch for it and abort the model loop.
  const stopper = new AbortController();
  const watcher = setInterval(() => {
    void runs.get(user.id, run.id).then((r) => { if (r?.status === 'cancelled') stopper.abort(); }).catch(() => {});
  }, 3000);

  try {
    const out = run.agent === 'code'
      ? await runCodeTask({
          user,
          prompt: run.prompt,
          projectId: run.projectId?.startsWith('local:') ? null : run.projectId,
          localRoot: run.projectId?.startsWith('local:') ? run.projectId.slice(6) : null,
          gitBaseline: options.gitBaseline,
          stepsSinceEdit: options.stepsSinceEdit,
          subtasks: options.subtasks ?? undefined,
          history: opts.history,
          pinnedModel: options.pinnedModel,
          maxSteps: stepsLeft,
          runId: run.id,
          signal: stopper.signal,
          onEvent: rec.sink,
          ...resumable,
        })
      : await runCoworkTask({ user, runId: run.id, prompt: run.prompt, history: opts.history, timezone: options.timezone, pinnedModel: options.pinnedModel, signal: stopper.signal, onEvent: rec.sink, ...resumable });

    if (out.paused) {
      await runs.saveOptions(user.id, run.id, { ...options, stepsUsed: (options.stepsUsed || 0) + out.steps, stepsSinceEdit: out.stepsSinceLastEdit ?? 0, subtasks: out.subtasks ?? null, ...recordFields(options, out) });
      // A first-segment cloud project is linked now, so the resumed segment works in the same files.
      if (out.projectId && out.projectId !== run.projectId) await runs.setProject(user.id, run.id, out.projectId);
      const capMin = Math.round((MAX_SEGMENTS * SEGMENT_MS) / 60_000);
      const fields = recordFields(options, out);
      // Two segments with no edit at all: stop now instead of burning the whole time cap.
      const outcome = pauseOutcome({ agent: run.agent, segment: run.segment, prompt: run.prompt, editsMade: fields.record.edits.length });
      const noProgress = outcome === 'early_abort';
      if (outcome !== 'continue') {
        await rec.flush();
        await runs.setLease(user.id, run.id, null);
        const report = buildReport({ prompt: run.prompt, record: fields.record, gitBefore: fields.gitBaseline, gitAfter: out.gitAfter, segmentsUsed: run.segment + 1 });
        await runs.saveOptions(user.id, run.id, { ...options, stepsUsed: (options.stepsUsed || 0) + out.steps, stepsSinceEdit: out.stepsSinceLastEdit ?? 0, subtasks: out.subtasks ?? null, ...fields, report });
        const reason = noProgress ? `STALLED: ${run.segment + 1} time segments passed with no edit, so the run was stopped early instead of using the full ${capMin} min. Files it read: ${(out.filesRead ?? []).slice(0, 15).join(', ') || '(none)'}. Retry with a smaller brief that names the exact file, line and change.` : undefined;
        await runs.update(user.id, run.id, {
          status: noProgress ? 'stalled' : 'partial',
          result: `${noProgress ? await modelHint(runs, user.id, run.id, out.model) : ''}${formatPartial(report, { segments: run.segment + 1, capMinutes: capMin, todos: remainingTodos(rec.events), diffStat: out.diffStat, reason })}`,
          filesChanged: report.filesChanged.map((f) => f.path),
          model: out.model,
          events: rec.events,
        });
        return;
      }
      await rec.flush();
      await runs.setLease(user.id, run.id, null);
      await runs.update(user.id, run.id, {
        status: 'paused',
        events: [...rec.events, { at: new Date().toISOString(), type: 'note', text: 'Reached this server call\'s time limit; progress saved, continuing automatically.' }],
      });
      await kickResume();
      return;
    }

    await rec.flush();
    // The web UI shows commands as chips; assistants on MCP get them in the text.
    // Out of steps mid-task: say so plainly instead of returning a half-finished sentence as the result.
    const ranOut = run.agent === 'code' && out.steps >= stepsLeft;
    const limitNote = ranOut ? `Stopped at the step limit (${totalSteps} steps) before finishing. Progress is saved; send feedback to continue.\n\nLast message: ` : '';
    await runs.setLease(user.id, run.id, null);
    if (run.agent === 'code') {
      // Facts come from recorded tool events and git state, never from the model's prose.
      const fields = recordFields(options, out);
      const report = buildReport({ prompt: run.prompt, record: fields.record, gitBefore: fields.gitBaseline, gitAfter: out.gitAfter, segmentsUsed: run.segment + 1 });
      await runs.saveOptions(user.id, run.id, { ...options, stepsUsed: (options.stepsUsed || 0) + out.steps, ...fields, report });
      const stalled = out.stalled ? stalledNote(out.stepsSinceLastEdit ?? 0, out.filesRead ?? [], out.stallReason) : '';
      const hint = out.stalled ? await modelHint(runs, user.id, run.id, out.model) : '';
      const result = `${stalled}${hint}${limitNote}${formatResult(report, out.text, fields.record)}`;
      await runs.update(user.id, run.id, { status: out.stalled ? 'stalled' : report.status, result, filesChanged: report.filesChanged.map((f) => f.path), model: out.model, events: rec.events });
    } else {
      await runs.update(user.id, run.id, { status: 'done', result: `${limitNote}${out.text}`, filesChanged: out.filesModified, model: out.model, events: rec.events });
    }
    if (out.projectId && out.projectId !== run.projectId) {
      // Link the auto-created project so feedback continues in the same files.
      await runs.setProject(user.id, run.id, out.projectId);
    }
  } catch (err) {
    await rec.flush();
    await runs.setLease(user.id, run.id, null);
    // A resumed run that finds the computer briefly offline waits for the next resume instead of failing.
    if (resumeMessages && isComputerOffline(err) && run.segment + 1 < MAX_SEGMENTS) {
      await runs.update(user.id, run.id, { status: 'paused', events: [...rec.events, { at: new Date().toISOString(), type: 'note', text: 'Your computer is not connected right now; will continue when it is back.' }] });
      return;
    }
    // Every model is busy or at its free limit: rest and retry later instead of failing. The run
    // keeps its checkpoint; a lease in the future makes the resumer wait until then.
    if (allModelsBusy(err) && run.segment + 1 < MAX_SEGMENTS) {
      const restMs = busyRestMs(run.segment);
      const at = new Date(Date.now() + restMs);
      // Lease first: a paused run with no lease would be claimed again right away.
      await runs.setLease(user.id, run.id, at.toISOString());
      await runs.update(user.id, run.id, {
        status: 'paused',
        events: [...rec.events, { at: new Date().toISOString(), type: 'note', text: `All free models are busy or at their limits; resting and retrying at ${at.toISOString().slice(11, 16)} UTC.` }],
      });
      return;
    }
    await runs.update(user.id, run.id, { status: 'error', error: errMessage(err) || String(err), events: rec.events });
  } finally {
    clearInterval(watcher);
  }
}

/** Why a stalled run stopped, and what it had read, so the director can retry with a sharper brief. */
export function stalledNote(steps: number, filesRead: string[], reason: 'no_edit' | 'repeat_failure' | null = 'no_edit'): string {
  if (reason === 'repeat_failure') return `STALLED: the same command failed the same way 6 times in a row, so the run was stopped instead of looping. Files it read: ${filesRead.slice(0, 15).join(', ') || '(none)'}. Look at the failing output yourself, then retry with a brief that states what the test expects and where the bug is.\n\n`;
  return `STALLED: stopped after ${steps} steps with no edit instead of spending the rest of the budget. Files it read: ${filesRead.slice(0, 15).join(', ') || '(none)'}. Retry with a smaller brief that names the exact file, line and change, or send feedback with that detail.\n\n`;
}

/** After a segment pauses: keep going, stop at the time cap (partial), or stop early because nothing is being edited. */
export function pauseOutcome(i: { agent: string; segment: number; prompt: string; editsMade: number; maxSegments?: number }): 'continue' | 'partial' | 'early_abort' {
  if (i.agent === 'code' && i.segment >= EARLY_ABORT_SEGMENT && i.editsMade === 0 && promptAsksForChanges(i.prompt)) return 'early_abort';
  return i.segment + 1 >= (i.maxSegments ?? MAX_SEGMENTS) ? 'partial' : 'continue';
}

/** A line offering a better model after a stall, from measured results of past runs (empty when there is no clear winner). */
export async function modelHint(runs: RunsRepo, userId: string, runId: string, current?: string | null): Promise<string> {
  const past = await runs.list(userId, 80).catch(() => []);
  const s = suggestModel(modelStats(past.filter((r) => r.id !== runId)), current);
  return s ? `${s}\n\n` : '';
}

/** The edits, commands and git baseline a run has recorded so far, including this segment's. */
export function recordFields(options: RunOptions, out: { edits?: any[]; commandsRun: any[]; externalChanges?: string[]; gitBaseline?: any }) {
  return {
    record: mergeRecords(options.record, { edits: out.edits || [], commands: out.commandsRun || [], external: out.externalChanges || [] }),
    gitBaseline: options.gitBaseline !== undefined ? options.gitBaseline : (out.gitBaseline ?? null),
  };
}

/** The whole model chain failed on limits, overload or timeouts (not on a real request error). */
export function allModelsBusy(err: unknown): boolean {
  const e = err as any;
  return isRetryableModelError(err) || e?.statusCode === 413 || /request too large|tokens per minute|\bITPM\b|\bTPM\b/i.test(String(e?.message || ''));
}

/** Rest before retrying a run whose models were all busy: 2, 4, 8… minutes, at most 20. */
export function busyRestMs(segment: number): number {
  return Math.min(20, 2 * 2 ** Math.max(0, Math.min(segment, 4))) * 60_000;
}

/** The paired computer is (briefly) unreachable: worth waiting for rather than failing. */
export function isComputerOffline(err: unknown): boolean {
  return err instanceof BridgeOfflineError || /desktop app is not connected|computer isn't connected/i.test(String((err as any)?.message || ''));
}

/** Asks a fresh invocation to continue paused runs now (cron also polls every 5 minutes). */
export async function kickResume(): Promise<void> {
  const secret = process.env.CRON_SECRET;
  if (!secret) return;
  await fetch(`${APP_URL}/api/v1/runs/resume`, { method: 'POST', headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(5000) }).catch(() => {});
}

/** Claims one run waiting to continue and runs its next segment. Returns the run id, if any. */
export async function resumeNextRun(loadUser: (id: string) => Promise<User | null>, runs = new RunsRepo()): Promise<string | null> {
  const run = await runs.claimResumable(LEASE_MS);
  if (!run) return null;
  const user = await loadUser(run.userId);
  if (!user) {
    await runs.setLease(run.userId, run.id, null);
    await runs.update(run.userId, run.id, { status: 'error', error: 'The account for this run no longer exists.' });
    return run.id;
  }
  if (!run.checkpoint?.length && run.segment > 1) {
    // Died twice before saving any step: retrying again would loop.
    await runs.setLease(user.id, run.id, null);
    await runs.update(user.id, run.id, { status: 'error', error: 'The run stopped before saving any progress. Send feedback to try again.' });
    return run.id;
  }
  await executeRun(user, run, {}, runs);
  return run.id;
}

export function buildFeedbackHistory(parent: AgentRun): ModelMessage[] {
  return [
    { role: 'user', content: parent.prompt },
    { role: 'assistant', content: parent.result || parent.error || '(no result)' },
  ];
}

export async function startRun(user: User, agent: RunAgent, prompt: string, opts: { projectId?: string | null; parentRunId?: string | null; source?: string } = {}) {
  return new RunsRepo().create(user.id, { agent, prompt, projectId: opts.projectId, parentRunId: opts.parentRunId, source: opts.source });
}
