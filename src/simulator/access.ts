/**
 * Whether this session lists the `simulator_*` tools: not for an account the dashboard says no to. It decides what is
 * listed, nothing else: access for a call is checked as before (on each call for projects and start; through a pass
 * reused for up to 240 s for the other tools). When the question itself fails, the account's last clear answer stands,
 * and without one the tools are listed: many clients list once, so a slow first answer would cost the whole session.
 */
import type { ApiResult } from "../issues/client";

export const ACCESS_KEY = "simulatorAccess";
export const ACCESS_TIMEOUT_MS = 2_500;
/** How long an answer is used before asking again. */
const ANSWER_MS = 10 * 60_000;
/** The same after a failed check. */
const FAILED_MS = 60_000;

interface Remembered {
  uid: string;
  letIn: boolean;
  checkedAt: number;
  failed?: boolean;
  /** After a failed check: the last clear answer was a no. */
  saidNo?: boolean;
}

export interface AccessOptions {
  storage: Pick<DurableObjectStorage, "get" | "put">;
  uid: string;
  /** The dashboard's project list, which answers 404 `not_found` to an account that is not allowed. */
  ask: () => Promise<ApiResult>;
  /** Told the status when the answer is neither yes nor no; 0 when there was none. */
  onFailure: (status: number) => void;
}

type Answer = { letIn: boolean } | { failedStatus: number };

/** The client's own timeout ends at the response headers, so the body needs this deadline. */
async function askWithin(ask: AccessOptions["ask"]): Promise<Answer> {
  let timer: number | null = null;
  try {
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), ACCESS_TIMEOUT_MS);
    });
    const answer = await Promise.race([ask(), deadline]);
    if (!answer) return { failedStatus: 0 };
    if (answer.ok && answer.status === 200 && Array.isArray(answer.data.workspaces)) return { letIn: true };
    // Only the dashboard's own word is a no. Another 401, 403 or 404 is a failed check.
    if (!answer.ok && answer.status === 404 && answer.body.error === "not_found") return { letIn: false };
    return { failedStatus: answer.status };
  } catch {
    return { failedStatus: 0 };
  } finally {
    clearTimeout(timer);
  }
}

export async function simulatorAccess({ storage, uid, ask, onFailure }: AccessOptions): Promise<boolean> {
  const stored = await storage.get<Remembered>(ACCESS_KEY);
  const last = stored?.uid === uid ? stored : undefined;
  const now = Date.now();
  if (last && now - last.checkedAt < (last.failed ? FAILED_MS : ANSWER_MS)) return last.letIn;

  const answer = await askWithin(ask);
  let next: Remembered;
  if ("letIn" in answer) {
    next = { uid, letIn: answer.letIn, checkedAt: now };
  } else {
    onFailure(answer.failedStatus);
    const saidNo = last?.failed ? last.saidNo === true : last?.letIn === false;
    next = { uid, letIn: !saidNo, checkedAt: now, failed: true, saidNo };
  }
  await storage.put(ACCESS_KEY, next);
  return next.letIn;
}
