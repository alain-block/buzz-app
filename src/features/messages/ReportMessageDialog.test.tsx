// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createRelaySession } from "../relay/session";
import type { RelayData, RelaySnapshot } from "../relay/service";
import { PublishRejected } from "../relay/outbox";
import type { LiveCallbacks } from "../relay/live";
import type { RelayEvent } from "../relay/events";
import {
  keypair,
  message,
  roster,
  completeHeads,
  flush,
  scriptedTransport,
  signed,
} from "../relay/testing";
import { MessageRow } from "./MessageRow";
import { ReportMessageProvider } from "./ReportMessageDialog";

const viewer = keypair(),
  other = keypair(),
  relay = keypair();
const root = message(other, "c", "Report me", 1);
const owners: { dispose(): void }[] = [];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const owner of owners.splice(0)) owner.dispose();
});

async function createSession(publish: (event: RelayEvent) => Promise<void>) {
  let live: LiveCallbacks | undefined;
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession(
    {
      ...wire.transport,
      writer: { sign: async (template) => signed(viewer, template), publish },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  owner.session.channels.ensure("c");
  live?.receive([roster(relay, "c", [viewer.pubkey], 1), root]);
  completeHeads(wire, relay, [root]);
  await flush();
  const row = owner.session.channels.window("c").rows[0];
  if (!row) throw new Error("Missing row");
  return { owner, row };
}

function createRelayStore(initial: RelaySnapshot) {
  let current = initial;
  const listeners = new Set<() => void>();
  const store: Pick<RelayData, "snapshot" | "subscribe"> = {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    relay: store,
    update(next: RelaySnapshot) {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

async function mount(
  publish: (event: RelayEvent) => Promise<void>,
  options: {
    relay?: Pick<RelayData, "snapshot" | "subscribe">;
    wrapRow?: (row: ReactNode) => ReactNode;
  } = {},
) {
  const { owner, row } = await createSession(publish);
  const rowNode = (
    <MessageRow
      row={row}
      session={owner.session}
      profile={undefined}
      media={() => undefined}
      onOpenLink={() => false}
      day={false}
      retry={undefined}
    />
  );
  const view = render(
    <ToastProvider>
      <ReportMessageProvider relay={options.relay}>
        {options.wrapRow ? options.wrapRow(rowNode) : rowNode}
      </ReportMessageProvider>
    </ToastProvider>,
  );
  return { owner, row, view };
}

it("keeps coarse-pointer entry on the dialog until a reason is chosen", async () => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: media === "(pointer: coarse)",
    media,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  }));
  const publish = vi.fn(async () => {});
  const user = userEvent.setup();
  await mount(publish);
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  const dialog = await screen.findByRole("dialog", { name: "Report message" });
  await waitFor(() => expect(document.activeElement).toBe(dialog));
  const reason = screen.getByRole("radio", { name: "Spam" });
  expect(reason.getAttribute("aria-checked")).toBe("false");
  await user.click(reason);
  expect(reason.getAttribute("aria-checked")).toBe("true");
  expect(publish).not.toHaveBeenCalled();
});

it("reports from the message menu, guards single-shot submit, keeps input after failure and confirms success", async () => {
  const user = userEvent.setup();
  let settle!: (error?: Error) => void;
  const publish = vi.fn(
    (_event: RelayEvent) =>
      new Promise<void>((resolve, reject) => {
        settle = (error) => (error ? reject(error) : resolve());
      }),
  );
  await mount(publish);
  const trigger = screen.getByRole("button", { name: "More message actions" });
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  const dialog = await screen.findByRole("dialog", { name: "Report message" });
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("radio", { name: "Spam" }),
    ),
  );
  const submit = screen.getByRole("button", { name: "Submit report" });
  expect(submit.hasAttribute("disabled")).toBe(true);
  await user.click(screen.getByRole("radio", { name: "Spam" }));
  await user.type(
    screen.getByRole("textbox", { name: "Additional context (optional)" }),
    "repeated links",
  );
  await user.click(submit);
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
  expect(submit.getAttribute("aria-busy")).toBe("true");
  expect(
    screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled"),
  ).toBe(true);
  // Pending submission cannot be dismissed or dispatched a second time.
  const form = dialog.querySelector("form");
  if (!form) throw new Error("Missing report form");
  fireEvent.submit(form);
  await user.keyboard("{Escape}");
  expect(dialog.isConnected).toBe(true);
  expect(publish).toHaveBeenCalledOnce();

  settle(new PublishRejected("blocked"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Failed to submit report",
  );
  expect(dialog.isConnected).toBe(true);
  expect(
    screen.getByRole("radio", { name: "Spam" }).getAttribute("aria-checked"),
  ).toBe("true");
  expect(
    (
      screen.getByRole("textbox", {
        name: "Additional context (optional)",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("repeated links");
  await user.click(submit);
  await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  expect(publish.mock.calls[1]?.[0]).toMatchObject({
    kind: 1984,
    content: "repeated links",
    tags: [
      ["p", other.pubkey],
      ["e", root.id, "spam"],
    ],
  });
  settle();
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull(),
  );
  expect(
    await screen.findByText("Report submitted to community moderators"),
  ).toBeTruthy();
  expect(
    screen.getAllByText("Report submitted to community moderators"),
  ).toHaveLength(1);
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  await user.click(screen.getByRole("button", { name: /dismiss/i }));
});

it("starts each report with an empty form", async () => {
  const user = userEvent.setup();
  await mount(async () => {});
  const trigger = screen.getByRole("button", { name: "More message actions" });
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  await user.click(await screen.findByRole("radio", { name: "Other" }));
  await user.type(screen.getByRole("textbox"), "unsent draft");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull(),
  );
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  expect(
    (
      (await screen.findByRole("radio", { name: "Other" })) as HTMLElement
    ).getAttribute("aria-checked"),
  ).toBe("false");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
});

it("omits the Report menu item when rendered outside ReportMessageProvider", async () => {
  const user = userEvent.setup();
  const { owner, row } = await createSession(async () => {});
  render(
    <ToastProvider>
      <MessageRow
        row={row}
        session={owner.session}
        profile={undefined}
        media={() => undefined}
        onOpenLink={() => false}
        day={false}
        retry={undefined}
      />
    </ToastProvider>,
  );
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await screen.findByRole("menu");
  expect(screen.queryByRole("menuitem", { name: "Report" })).toBeNull();
  expect(screen.queryByRole("separator")).toBeNull();
});

it("skips returning focus when the opener row has scrolled out of its scroll container", async () => {
  const user = userEvent.setup();
  let rowRect = new DOMRect(0, 120, 800, 48);
  const scrollerRect = new DOMRect(0, 0, 800, 400);
  await mount(async () => {}, {
    wrapRow: (node) => (
      <section data-message-scroller="" data-testid="scroller">
        {node}
      </section>
    ),
  });
  const scroller = screen.getByTestId("scroller");
  const rowElement = scroller.querySelector<HTMLElement>(
    `[data-message-id="${root.id}"]`,
  );
  if (!rowElement) throw new Error("Missing row element");
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(scrollerRect);
  vi.spyOn(rowElement, "getBoundingClientRect").mockImplementation(
    () => rowRect,
  );
  const trigger = screen.getByRole("button", { name: "More message actions" });
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  await screen.findByRole("dialog", { name: "Report message" });

  // Scroll the originating row out of view before closing the dialog.
  rowRect = new DOMRect(0, -160, 800, 48);
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull(),
  );
  await act(async () => {});
  expect(document.activeElement).not.toBe(trigger);
});

it("retires an open or pending report when the active relay session changes without stale toast", async () => {
  const user = userEvent.setup();
  let settle!: () => void;
  const publish = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
  );
  const first = await createSession(publish);
  const second = await createSession(async () => {});
  const relayStore = createRelayStore({
    status: "ready",
    generation: 1,
    scope: "https://a.test:viewer",
    viewer: viewer.pubkey,
    session: first.owner.session,
  });
  render(
    <ToastProvider>
      <ReportMessageProvider relay={relayStore.relay}>
        <MessageRow
          row={first.row}
          session={first.owner.session}
          profile={undefined}
          media={() => undefined}
          onOpenLink={() => false}
          day={false}
          retry={undefined}
        />
      </ReportMessageProvider>
    </ToastProvider>,
  );
  const trigger = screen.getByRole("button", { name: "More message actions" });
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  await screen.findByRole("dialog", { name: "Report message" });
  await user.click(screen.getByRole("radio", { name: "Spam" }));
  await user.click(screen.getByRole("button", { name: "Submit report" }));
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());

  act(() => {
    relayStore.update({
      status: "ready",
      generation: 2,
      scope: "https://b.test:viewer",
      viewer: viewer.pubkey,
      session: second.owner.session,
    });
  });
  expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull();
  expect(document.activeElement).not.toBe(trigger);

  await act(async () => settle());
  expect(
    screen.queryByText("Report submitted to community moderators"),
  ).toBeNull();
});

it("retires a pending report cleanly when its session is disposed", async () => {
  const user = userEvent.setup();
  let settle!: () => void;
  const publish = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
  );
  const { owner } = await mount(publish);
  await user.click(
    screen.getByRole("button", { name: "More message actions" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Report" }));
  await screen.findByRole("dialog", { name: "Report message" });
  await user.click(screen.getByRole("radio", { name: "Spam" }));
  await user.click(screen.getByRole("button", { name: "Submit report" }));
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());

  act(() => owner.dispose());
  expect(screen.queryByRole("dialog", { name: "Report message" })).toBeNull();

  await act(async () => settle());
  expect(
    screen.queryByText("Report submitted to community moderators"),
  ).toBeNull();
});
