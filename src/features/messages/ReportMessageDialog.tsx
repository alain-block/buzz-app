import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { FlagIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog, type DialogProps } from "../../shared/design-system/ui/Dialog";
import { Field } from "../../shared/design-system/ui/Field";
import { Radio, RadioGroup } from "../../shared/design-system/ui/RadioGroup";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import type { ReportType } from "../relay/messages";
import type { RelayData } from "../relay/service";
import type { RelaySession } from "../relay/session";

/** Same order and copy as Buzz desktop; `other` reads as the fallback. */
const CATEGORIES: readonly (readonly [ReportType, string])[] = [
  ["spam", "Spam"],
  ["profanity", "Profanity or hate speech"],
  ["nudity", "Nudity or sexual content"],
  ["impersonation", "Impersonation"],
  ["malware", "Malware or scam"],
  ["illegal", "Illegal content"],
  ["other", "Other"],
];

export type ReportMessageRequest = Readonly<{
  session: RelaySession;
  messageId: string;
  report(type: ReportType, note: string): Promise<void>;
  finalFocus?: RefObject<HTMLElement | null> | undefined;
}>;

export type ReportMessageControl = Readonly<{
  open(request: ReportMessageRequest): void;
  reporting: boolean;
}>;

type ActiveReport = ReportMessageRequest & {
  id: number;
  scope?: string | undefined;
  viewer?: string | undefined;
  retired: boolean;
};

type ReportStore = {
  get(): ActiveReport | undefined;
  subscribe(listener: () => void): () => void;
  open(request: ReportMessageRequest): void;
  close(entry: ActiveReport, submitted: boolean): void;
  retire(entry: ActiveReport): void;
  isReporting(session: RelaySession | undefined, messageId: string): boolean;
};

const ReportMessageContext = createContext<ReportStore | undefined>(undefined);
const noSubscribe = () => () => {};

function createReportStore(
  readRelay: () => Pick<RelayData, "snapshot" | "subscribe"> | undefined,
  notify: (title: string, tone: "success" | "error" | "info") => void,
): ReportStore {
  let current: ActiveReport | undefined;
  let nextId = 0;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const isStale = (entry: ActiveReport) => {
    if (entry.retired || entry.session.lifetimeSignal?.aborted) return true;
    const snapshot = readRelay()?.snapshot();
    return (
      !!snapshot &&
      (snapshot.session !== entry.session ||
        snapshot.scope !== entry.scope ||
        snapshot.viewer !== entry.viewer)
    );
  };
  return {
    get: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open(request) {
      if (current) {
        if (!isStale(current)) return;
        current.retired = true;
        current = undefined;
      }
      if (request.session.lifetimeSignal?.aborted) return;
      const snapshot = readRelay()?.snapshot();
      if (snapshot && snapshot.session !== request.session) return;
      current = {
        ...request,
        id: ++nextId,
        scope: snapshot?.scope,
        viewer: snapshot?.viewer,
        retired: false,
      };
      emit();
    },
    close(entry, submitted) {
      if (current !== entry) return;
      const stale = isStale(entry);
      if (stale) entry.retired = true;
      current = undefined;
      emit();
      if (submitted && !stale)
        notify("Report submitted to community moderators", "success");
    },
    retire(entry) {
      if (current !== entry) return;
      entry.retired = true;
      current = undefined;
      emit();
    },
    isReporting(session, messageId) {
      return (
        !!current &&
        !!session &&
        current.session === session &&
        current.messageId === messageId
      );
    },
  };
}

function findScrollContainer(element: HTMLElement): HTMLElement | null {
  const messageScroller = element.closest<HTMLElement>(
    "[data-message-scroller]",
  );
  if (messageScroller) return messageScroller;
  const view = element.ownerDocument.defaultView;
  if (!view) return null;
  for (
    let parent = element.parentElement;
    parent;
    parent = parent.parentElement
  ) {
    const { overflowY, overflowX } = view.getComputedStyle(parent);
    if (
      overflowY === "auto" ||
      overflowY === "scroll" ||
      overflowY === "clip" ||
      overflowX === "auto" ||
      overflowX === "scroll" ||
      overflowX === "clip"
    )
      return parent;
  }
  return null;
}

/** True when returning focus to `element` will not target a hidden or offscreen control. */
function isVisibleInScrollContainer(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  if (element.closest("[hidden], [inert]") || element.matches(":disabled"))
    return false;
  if (element.checkVisibility?.({ visibilityProperty: true }) === false)
    return false;
  const row = element.closest("[data-message-actions]")
    ? element.closest<HTMLElement>("[data-message-id]")
    : null;
  const rowRect = row?.getBoundingClientRect();
  const rect =
    rowRect && (rowRect.width > 0 || rowRect.height > 0)
      ? rowRect
      : element.getBoundingClientRect();
  const scroller = findScrollContainer(element);
  const viewport = scroller?.getBoundingClientRect();
  // Unmeasured test DOM (jsdom) reports zero rects for everything.
  if (
    rect.width === 0 &&
    rect.height === 0 &&
    (!viewport || (viewport.width === 0 && viewport.height === 0))
  )
    return true;
  if (rect.width === 0 && rect.height === 0) return false;
  if (viewport && (viewport.width > 0 || viewport.height > 0)) {
    if (
      rect.bottom <= viewport.top ||
      rect.top >= viewport.bottom ||
      rect.right <= viewport.left ||
      rect.left >= viewport.right
    )
      return false;
  }
  const view = element.ownerDocument.defaultView;
  if (view && view.innerHeight > 0 && view.innerWidth > 0) {
    if (
      rect.bottom <= 0 ||
      rect.top >= view.innerHeight ||
      rect.right <= 0 ||
      rect.left >= view.innerWidth
    )
      return false;
  }
  return true;
}

/**
 * Window-level host for reporting a message. Lifting the dialog above lists
 * and panes lets a report survive virtualized row eviction, activity
 * regrouping and same-workspace pane switches without pinning rows mounted.
 */
export function ReportMessageProvider({
  relay,
  children,
}: {
  relay?: Pick<RelayData, "snapshot" | "subscribe"> | undefined;
  children: ReactNode;
}) {
  const notify = useToastNotification();
  const relayRef = useRef(relay);
  relayRef.current = relay;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const [store] = useState(() =>
    createReportStore(
      () => relayRef.current,
      (title, tone) => notifyRef.current(title, tone),
    ),
  );
  const active = useSyncExternalStore(store.subscribe, store.get, store.get);
  useLayoutEffect(() => {
    if (!active) return;
    const retire = () => store.retire(active);
    const check = () => {
      if (active.session.lifetimeSignal?.aborted) {
        retire();
        return;
      }
      const snapshot = relay?.snapshot();
      if (
        snapshot &&
        (snapshot.session !== active.session ||
          snapshot.scope !== active.scope ||
          snapshot.viewer !== active.viewer)
      )
        retire();
    };
    check();
    if (store.get() !== active) return;
    const signal = active.session.lifetimeSignal;
    signal?.addEventListener("abort", retire, { once: true });
    const unsubscribe = relay?.subscribe(check);
    return () => {
      signal?.removeEventListener("abort", retire);
      unsubscribe?.();
    };
  }, [active, relay, store]);
  return (
    <ReportMessageContext value={store}>
      {children}
      {active && (
        <ReportMessageDialog
          key={active.id}
          report={active.report}
          close={(submitted) => store.close(active, submitted)}
          finalFocus={() => {
            if (active.retired) return false;
            const trigger = active.finalFocus?.current ?? null;
            return trigger && isVisibleInScrollContainer(trigger)
              ? trigger
              : false;
          }}
        />
      )}
    </ReportMessageContext>
  );
}

/** Report controller for a message row, or undefined outside `ReportMessageProvider`. */
export function useReportMessage(
  session: RelaySession | undefined,
  messageId: string,
): ReportMessageControl | undefined {
  const store = useContext(ReportMessageContext);
  const reporting = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    () => (store ? store.isReporting(session, messageId) : false),
    () => false,
  );
  return useMemo(
    () => (store ? { open: store.open, reporting } : undefined),
    [store, reporting],
  );
}

export function ReportMessageDialog({
  report,
  close,
  finalFocus,
}: {
  report(type: ReportType, note: string): Promise<void>;
  close(submitted: boolean): void;
  finalFocus?: DialogProps["finalFocus"];
}) {
  const formId = useId();
  const reason = useRef<HTMLButtonElement>(null);
  const [category, setCategory] = useState<ReportType | null>(null);
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const submit = async () => {
    if (!category || pending || submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      await report(category, note);
      if (mounted.current) close(true);
    } catch {
      if (mounted.current) {
        submitting.current = false;
        setError("Failed to submit report. Try again.");
        setPending(false);
      }
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending && !submitting.current) close(false);
      }}
      dismissOnOutsideClick={false}
      preventClose={pending}
      finalFocus={finalFocus}
      initialFocus={(type) =>
        type === "touch" || window.matchMedia?.("(pointer: coarse)").matches
          ? (reason.current?.closest<HTMLElement>('[role="dialog"]') ?? null)
          : reason.current
      }
      title={
        <span className="flex items-center gap-2">
          <FlagIcon size={16} aria-hidden="true" />
          Report message
        </span>
      }
      description="Reports go to this community's moderators for review. The author is not notified of who reported them."
      actions={
        <>
          <Button
            disabled={pending}
            onClick={() => {
              if (!pending && !submitting.current) close(false);
            }}
          >
            Cancel
          </Button>
          <Button
            variant="prominent"
            type="submit"
            form={formId}
            disabled={!category}
            loading={pending}
          >
            Submit report
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void submit();
        }}
      >
        <Field label="Reason" error={error || undefined}>
          <RadioGroup<ReportType | null>
            name="report-reason"
            value={category}
            disabled={pending}
            onValueChange={setCategory}
          >
            {CATEGORIES.map(([value, label], index) => (
              <Radio
                ref={index === 0 ? reason : undefined}
                key={value}
                value={value}
                label={label}
              />
            ))}
          </RadioGroup>
        </Field>
        <Field label="Additional context (optional)">
          <Textarea
            rows={3}
            placeholder="Add anything that helps moderators..."
            value={note}
            disabled={pending}
            onChange={(event) => setNote(event.target.value)}
          />
        </Field>
      </form>
    </Dialog>
  );
}
