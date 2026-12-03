/** Update UI with a fake preload bridge: no Electron, network or updates. */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { describe, it, after, afterEach } from "node:test";
import { readFileSync } from "node:fs";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { InteractionLayersProvider, useInteractionLayer } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { sameReleaseTrack } from "../selfhost/src/version-order.ts";
import { aboutButton, desktopAppButton, UpdateSettings, readDesktopAppStatus, useDesktopAppUpdate, type DesktopAppStatus, type UpdateState } from "../components/settings/update-settings.tsx";
import { updateButtonTooltip } from "../components/update-tooltips.ts";
import { AUTO_RELOAD_KEY, AUTO_RELOAD_MEMORY, claimAutoReload, downloadingTooltip, downloadRingOffset, hasUnsentMessage, resolveUpdateControl, retryTooltip, shownReleaseNotes, SidebarUpdatePill, updateControlTooltip } from "../components/sidebar-update-pill.tsx";
import { createRequire } from "node:module";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { formatReleaseAge, ReleaseNoteSections, UpdateReleaseNotes } from "../components/release-notes-view.tsx";
import WhatsNewDialog, { WhatsNewBody } from "../components/whats-new-dialog.tsx";
import { trackInputModality } from "../components/sidebar-keyboard.ts";
import { holdWhatsNew } from "../components/whats-new-hold.ts";
import { InstallUpdateDialog } from "../components/install-update-dialog.tsx";
import { SettingsDialogBody } from "../components/settings/settings-dialog.tsx";
import nextConfig from "../next.config.ts";
import { Toaster, toastManager } from "../components/ui/toast.tsx";
import { UpdateLaunchNotice } from "../components/update-toasts.tsx";
import { TOOLTIP_DELAY_MS } from "../components/ui/tooltip.tsx";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { KeyboardShortcuts } from "../components/keyboard-shortcuts.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent });
// A per-tab sessionStorage (linkedom has none): the automatic reload's once-per-version memory.
const tabStorage = new Map<string, string>();
const sessionStorageFake = { getItem: (key: string) => tabStorage.get(key) ?? null, setItem: (key: string, value: string) => { tabStorage.set(key, String(value)); } };
Object.defineProperty(dom.window, "sessionStorage", { configurable: true, writable: true, value: sessionStorageFake });
const restoreModalDom = installModalDom(dom);
after(restoreModalDom);
const originalFetch = globalThis.fetch;
const roots: { root: Root; host: HTMLElement }[] = [];
const state = (over: Partial<UpdateState> = {}): UpdateState => ({ status: "idle", version: null, revision: 0, ...over });
const props = { version: "0.3.7", homepage: "https://github.com/amosblomqvist/learnharness" };
const q = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-testid='${id}']`);
/** Settings' update buttons can't be pressed (aria-disabled), yet stay focusable (never `disabled`). */
const inert = (element: HTMLElement | null) => {
	assert.ok(element, "missing button");
	assert.equal(element.hasAttribute("disabled"), false, "never natively disabled: the keyboard keeps it");
	return element.getAttribute("aria-disabled") === "true";
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function bridge(initial = state(), snapshot = Promise.resolve(initial)) {
	const listeners = new Set<(value: UpdateState) => void>();
	const calls = { check: 0, install: 0, get: 0, download: 0 };
	let checkFailure: Error | null = null;
	window.lh = {
		expandWindow() {},
		getUpdateState: () => { calls.get++; return snapshot; },
		onUpdateStatus: cb => { listeners.add(cb); return () => { listeners.delete(cb); }; },
		checkForUpdates: async () => { calls.check++; if (checkFailure) throw checkFailure; },
		installUpdate: async () => { calls.install++; return true; },
		downloadUpdate: async () => { calls.download++; },
	};
	return {
		calls, listeners,
		failCheck: () => { checkFailure = new Error("sensitive raw diagnostics"); },
		push: async (value: UpdateState) => { await act(async () => { for (const listener of listeners) listener(value); }); },
	};
}

async function mount(element: React.ReactElement) {
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host); roots.push({ root, host });
	await act(async () => { root.render(<InteractionLayersProvider>{element}</InteractionLayersProvider>); });
	return host;
}

async function unmountAllRoots() {
	for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); }
}

async function click(element: HTMLElement | null) {
	assert.ok(element, "missing click target");
	await act(async () => { element.click(); });
}

/** A mouse over `element`: what opens the notes (pointerenter) and the plain tooltip (pointermove). */
async function hover(element: HTMLElement) {
	const pointer = (type: string, bubbles = true) => Object.assign(new window.Event(type, { bubbles, cancelable: true }), { pointerType: "mouse", button: 0, isPrimary: true });
	await act(async () => { element.dispatchEvent(pointer("pointerover")); element.dispatchEvent(pointer("pointerenter", false)); element.dispatchEvent(pointer("pointermove")); });
}

/** After the tooltip's open delay, whether the plain tooltip opened: its trigger's state (linkedom
 *  can't lay out the positioned content itself; tests/passive-tooltip.test.tsx covers that). */
async function plainTooltipOpens(trigger: HTMLElement) {
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, TOOLTIP_DELAY_MS + 50)); });
	return trigger.getAttribute("data-state") === "delayed-open";
}

// linkedom has no capture phase (it runs a window capture listener last, at bubble time), so
// keydown capture listeners on the window are kept here and `key` runs them first, as a browser does.
const windowKeyCapture = new Set<EventListenerOrEventListenerObject>();
const isCapture = (options?: boolean | AddEventListenerOptions | EventListenerOptions) => options === true || (typeof options === "object" && !!options.capture);
const addWindowListener = dom.window.addEventListener.bind(dom.window);
const removeWindowListener = dom.window.removeEventListener.bind(dom.window);
dom.window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
	if (type === "keydown" && isCapture(options)) windowKeyCapture.add(listener);
	else addWindowListener(type, listener, options);
}) as typeof dom.window.addEventListener;
dom.window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
	if (type === "keydown" && isCapture(options)) windowKeyCapture.delete(listener);
	else removeWindowListener(type, listener, options);
}) as typeof dom.window.removeEventListener;

/** A keydown from `element`: the window's capture listeners, then (unless one stopped it) the
 *  target and the bubble through React's root to the document and the window. */
async function key(element: Element, name: string, { shiftKey = false, altKey = false, ctrlKey = false, metaKey = false } = {}) {
	const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: name, shiftKey, altKey, ctrlKey, metaKey });
	let stopped = false;
	const stop = event.stopPropagation.bind(event);
	event.stopPropagation = () => { stopped = true; stop(); };
	await act(async () => {
		for (const listener of [...windowKeyCapture]) {
			if (typeof listener === "function") listener.call(window, event); else listener.handleEvent(event);
			if (stopped) return;
		}
		element.dispatchEvent(event);
	});
}

/** A Tab keydown the way the browser delivers it: the window's capture listeners (the layers
 *  provider prevents native Tab there), then the target and the bubble to the app's shortcuts. */
async function keyTab(element: Element) {
	const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Tab", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false });
	await act(async () => {
		for (const listener of [...windowKeyCapture]) {
			if (typeof listener === "function") listener.call(window, event); else listener.handleEvent(event);
		}
		element.dispatchEvent(event);
	});
	return event;
}

/** Keyboard focus (linkedom can't match :focus-visible). */
function keyboardFocusable(element: HTMLElement) {
	const matches = element.matches.bind(element);
	element.matches = (selector: string) => selector === ":focus-visible" || matches(selector);
	return element;
}

afterEach(async () => {
	for (const { root, host } of roots.splice(0)) {
		await act(async () => { root.unmount(); }); host.remove();
	}
	// FocusScope's delayed cleanup still needs the installed fixture DOM.
	await new Promise(resolve => setTimeout(resolve, 5));
	delete window.lh;
	globalThis.fetch = originalFetch;
	tabStorage.clear();
	Object.defineProperty(dom.window, "sessionStorage", { configurable: true, writable: true, value: sessionStorageFake });
});

describe("version and contextual copy", () => {
	it("build metadata comes from package.json and exposes only public version/homepage values", () => {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		assert.deepEqual(nextConfig.env, { LH_VERSION: pkg.version, LH_HOMEPAGE: pkg.homepage });
	});

	it("T3's About button (SettingsPanels.tsx:300-328): six labels, three descriptions, and when it can be pressed", () => {
		const row = (over: Partial<UpdateState>) => { const b = aboutButton(state(over)); return [b.action, b.label, b.disabled, b.description]; };
		assert.deepEqual(row({ status: "available", version: "0.3.8", availableVersion: "0.3.8" }), ["download", "Download", false, "Update available."]);
		assert.deepEqual(row({ status: "downloaded", version: "0.3.8" }), ["install", "Install", false, "Update available."]);
		assert.deepEqual(row({ status: "checking" }), ["none", "Checking…", true, "Current version of the application."]);
		assert.deepEqual(row({ status: "downloading", version: "0.3.8" }), ["none", "Downloading…", true, "Current version of the application."]);
		assert.deepEqual(row({ status: "up-to-date" }), ["none", "Up to Date", false, "Current version of the application."]);
		for (const status of ["idle", "error"] as const) assert.deepEqual(row({ status }), ["none", "Check for Updates", false, "Current version of the application."], status);
		assert.deepEqual(row({ status: "disabled" }), ["none", "Check for Updates", true, "Automatic updates are not available in this build."], "the reason updates are off");
		assert.deepEqual(row({ status: "disabled", message: "This server isn't run by the lh launcher." }), ["none", "Check for Updates", true, "This server isn't run by the lh launcher."]);
		assert.deepEqual([aboutButton(null).label, aboutButton(null).disabled, aboutButton(null).tooltip], ["Check for Updates", true, null], "no state yet");
		// T3's retries: a failed download downloads again, an error that kept a download installs it.
		assert.deepEqual(row({ status: "error", errorContext: "download", availableVersion: "0.3.8" }), ["download", "Download", false, "Update available."]);
		assert.deepEqual(row({ status: "error", errorContext: "install", downloadedVersion: "0.3.8" }), ["install", "Install", false, "Update available."]);
	});

	it("the button's tooltip is the sidebar's (T3's getDesktopUpdateButtonTooltip)", () => {
		const tip = (over: Partial<UpdateState>) => updateButtonTooltip(state(over));
		assert.equal(tip({ status: "available", version: "0.3.8", availableVersion: "0.3.8" }), "Update 0.3.8 ready to download");
		assert.equal(tip({ status: "available", availableVersion: "0.3.8", errorContext: "download" }), "Download failed for 0.3.8. Click to retry.");
		assert.equal(tip({ status: "downloading", downloadPercent: 42.9 }), "Downloading update (42%)");
		assert.equal(tip({ status: "downloading", preparing: true }), "Preparing update");
		assert.equal(tip({ status: "downloaded", version: "0.3.8" }), "Update 0.3.8 downloaded. Click to restart and install.");
		assert.equal(tip({ status: "downloaded", downloadedVersion: "0.3.8", notAppliedVersion: "0.3.8" }), "Update 0.3.8 did not apply. Click to retry.");
		assert.equal(tip({ status: "error", message: "Couldn’t check for updates. Try again later." }), "Couldn’t check for updates. Try again later.");
		assert.equal(tip({ status: "error" }), "Update failed");
		for (const status of ["idle", "up-to-date", "checking", "disabled"] as const) assert.equal(tip({ status }), "Up to date", status);
	});
});

describe("General update rows", () => {
	it("browser/SSR shows the version, its release notes and T3's button, with no toggle", () => {
		const html = renderToStaticMarkup(<UpdateSettings {...props} />);
		assert.ok(html.includes("Version 0.3.7"));
		assert.ok(html.includes(`${props.homepage}/releases/tag/v0.3.7`));
		assert.ok(html.includes("Check for Updates")); assert.ok(html.includes("Current version of the application."));
		assert.ok(!html.includes("row-auto-update")); assert.ok(!html.includes("automatically"));
	});

	it("an unavailable updater: the button can't be pressed and the description says why", async () => {
		const b = bridge(state({ status: "disabled" })); const host = await mount(<UpdateSettings {...props} />);
		assert.equal(q(host, "update-button")!.textContent, "Check for Updates");
		assert.equal(inert(q(host, "update-button")), true);
		assert.equal(q(host, "update-description")!.textContent, "Automatic updates are not available in this build.");
		await click(q(host, "update-button")); assert.equal(b.calls.check, 0);
	});

	it("one row and no toggle; opening Settings never checks; the button checks", async () => {
		const b = bridge(); const host = await mount(<UpdateSettings {...props} />);
		assert.deepEqual([...host.children].map(el => el.getAttribute("data-testid")), ["row-version"]);
		assert.ok(q(host, "row-version")!.contains(q(host, "update-button")));
		assert.equal(q(host, "toggle-auto-update"), null);
		assert.equal(b.calls.check, 0);
		await click(q(host, "update-button")); assert.equal(b.calls.check, 1);
	});

	it("one button goes through the labels, the same element throughout, and Install confirms first", async () => {
		const b = bridge(); const host = await mount(<UpdateSettings {...props} />);
		const button = q(host, "update-button")! as HTMLButtonElement;
		const seen = async (next: UpdateState) => { await b.push(next); assert.equal(q(host, "update-button"), button, "the same element"); return [button.textContent, inert(button), q(host, "update-description")!.textContent]; };
		assert.deepEqual(await seen(state({ status: "checking", revision: 1 })), ["Checking…", true, "Current version of the application."]);
		assert.deepEqual(await seen(state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", revision: 2 })), ["Download", false, "Update available."]);
		await click(button); assert.equal(b.calls.download, 1, "Download downloads, only on the click");
		assert.deepEqual(await seen(state({ status: "downloading", version: "0.3.8", revision: 3 })), ["Downloading…", true, "Current version of the application."]);
		assert.deepEqual(await seen(state({ status: "downloaded", version: "0.3.8", revision: 4 })), ["Install", false, "Update available."]);
		await click(button);
		assert.equal(b.calls.install, 0, "Install confirms first");
		assert.equal(inert(button), true, "pending while the confirm is open (T3's isUpdateActionPending)");
		assert.equal(q(document, "install-update-title")!.textContent, "Install update 0.3.8 and restart LearnHarness?");
		await click(q(document, "install-update-confirm")); assert.equal(b.calls.install, 1);
		assert.deepEqual(await seen(state({ status: "up-to-date", revision: 5 })), ["Up to Date", false, "Current version of the application."]);
		assert.deepEqual(await seen(state({ status: "error", revision: 6 })), ["Check for Updates", false, "Current version of the application."]);
		await click(button); assert.equal(b.calls.check, 1);
	});

	it("hovering the button shows its tooltip", async () => {
		bridge(state({ status: "downloaded", version: "0.3.8", revision: 1 })); const host = await mount(<UpdateSettings {...props} />);
		const button = q(host, "update-button")!;
		await hover(button);
		assert.equal(await plainTooltipOpens(button), true, "its text is aboutButton's tooltip, pinned above");
	});

	it("a restarted self-hosted server (new instance) is not ignored for counting revisions from 0 again", async () => {
		let body: UpdateState = state({ status: "downloaded", version: "0.3.8", revision: 9, instance: "old" });
		const handlers = new Map<string, (data: string) => void>();
		const source = { close() {}, onOpen() {}, onEvent: (name: string, cb: (data: string) => void) => { handlers.set(name, cb); } };
		const connect = () => source;
		globalThis.fetch = async () => Response.json(body);
		const host = await mount(<ServerEventsProvider connect={connect}><SidebarUpdatePill /></ServerEventsProvider>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "install");
		body = state({ status: "up-to-date", revision: 1, instance: "new" });
		await act(async () => { handlers.get("update-changed")!("{}"); await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "check", "the new server's lower revision is accepted");
	});

	it("the server's Download posts /api/updates/download and shows what it answers; a failed download offers the retry", async () => {
		const serve = (answer: UpdateState) => {
			const posts: string[] = [];
			const offer = state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", revision: 1 });
			globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
				if (init?.method === "POST") { posts.push(String(input)); return Response.json(answer); }
				return Response.json(offer);
			};
			return posts;
		};
		const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const posts = serve(state({ status: "downloaded", version: "0.3.8", availableVersion: "0.3.8", revision: 3 }));
		const host = await mount(<UpdateSettings {...props} />);
		await tick();
		assert.equal(q(host, "update-button")!.textContent, "Download");
		await click(q(host, "update-button")); await tick();
		assert.deepEqual(posts, ["/api/updates/download"]);
		assert.equal(q(host, "update-button")!.textContent, "Install");

		await unmountAllRoots();
		serve(state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", errorContext: "download", message: "SHA-256 mismatch", revision: 3 }));
		const failed = await mount(<UpdateSettings {...props} />);
		await tick();
		await click(q(failed, "update-button")); await tick();
		assert.equal(q(failed, "update-button")!.textContent, "Download", "the offer stays");
		assert.equal(aboutButton(state({ status: "available", availableVersion: "0.3.8", errorContext: "download" })).tooltip, "Download failed for 0.3.8. Click to retry.");
		assert.equal(q(document, "toast"), null, "the server's updater raises no toasts");
		// The other pages read it after the server's update-changed event.
		await unmountAllRoots();
		globalThis.fetch = async () => Response.json(state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", errorContext: "download", revision: 3 }));
		const sidebar = await mount(<SidebarUpdatePill />);
		await tick();
		assert.equal(q(sidebar, "update-pill")!.getAttribute("aria-label"), "Download failed for 0.3.8. Click to retry.", "the sidebar retries it too");
	});

	it("a self-hosted server's refused update and stale-feed warning show in the row", async () => {
		const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const refused = "Update refused (unknown key): the update feed is signed by key 0123456789abcdef, which this install doesn't trust.";
		const warning = "The newest signed update feed is 9 days old (signed 2026-11-20T00:00:00Z). Updates may be blocked: no newer signed nightly has reached this install.";
		globalThis.fetch = async () => Response.json(state({ status: "error", message: refused, feedWarning: warning, revision: 2 }));
		const host = await mount(<UpdateSettings {...props} />);
		await tick();
		assert.equal(q(host, "update-problem")?.textContent, refused);
		assert.equal(q(host, "update-feed-warning")?.textContent, warning);
		await unmountAllRoots();
		globalThis.fetch = async () => Response.json(state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", errorContext: "download", message: "Update refused (hash mismatch): the linux-x64 archive for 0.3.8 doesn't match the signed SHA-256.", revision: 2 }));
		const download = await mount(<UpdateSettings {...props} />);
		await tick();
		assert.match(q(download, "update-problem")?.textContent ?? "", /^Update refused \(hash mismatch\)/);
		assert.equal(q(download, "update-feed-warning"), null);
		await unmountAllRoots();
		// The newest feed was refused while an earlier offer stays on screen: the refusal shows beside it.
		globalThis.fetch = async () => Response.json(state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", feedRefusal: refused, revision: 2 }));
		const kept = await mount(<UpdateSettings {...props} />);
		await tick();
		assert.equal(q(kept, "update-problem")?.textContent, refused);
		await unmountAllRoots();
		globalThis.fetch = async () => Response.json(state({ status: "up-to-date", revision: 2 }));
		const quiet = await mount(<UpdateSettings {...props} />);
		await tick();
		assert.equal(q(quiet, "update-problem"), null);
		assert.equal(q(quiet, "update-feed-warning"), null);
	});

	it("a state that offers something else closes the Install confirm for good, and the button works again", async () => {
		const b = bridge(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
		const host = await mount(<UpdateSettings {...props} />);
		await click(q(host, "update-button"));
		assert.ok(q(document, "install-update-title"), "the confirm is open");
		await b.push(state({ status: "available", version: "0.3.9", availableVersion: "0.3.9", revision: 2 }));
		assert.equal(q(document, "install-update-title"), null, "a newer offer closes it");
		assert.deepEqual([q(host, "update-button")!.textContent, inert(q(host, "update-button"))], ["Download", false], "not left pending");
		await click(q(host, "update-button")); assert.equal(b.calls.download, 1);
		await b.push(state({ status: "downloaded", version: "0.3.9", revision: 3 }));
		assert.equal(q(document, "install-update-title"), null, "it never reopens by itself (another client downloaded it)");
		assert.equal(b.calls.install, 0);
	});

	it("while checking or downloading the button keeps keyboard focus, shows its tooltip and a press does nothing", async () => {
		const b = bridge(); const host = await mount(<UpdateSettings {...props} />);
		const button = keyboardFocusable(q(host, "update-button")!);
		await act(async () => { button.focus(); });
		await b.push(state({ status: "downloading", version: "0.3.8", downloadPercent: 40, revision: 1 }));
		assert.equal(document.activeElement, button, "focus stays on it");
		assert.equal(inert(button), true);
		assert.equal(aboutButton(state({ status: "downloading", downloadPercent: 40 })).tooltip, "Downloading update (40%)");
		await act(async () => { button.blur(); button.focus(); });
		assert.equal(button.getAttribute("data-state"), "instant-open", "keyboard focus opens the tooltip with the percent");
		await click(button);
		await b.push(state({ status: "checking", revision: 2 }));
		await click(button);
		assert.deepEqual([b.calls.check, b.calls.download, b.calls.install], [0, 0, 0], "a press while busy does nothing");
	});

	it("a self-hosted server's Check or Download that can't be sent says so in the row", async () => {
		globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "POST") return new Response(JSON.stringify({ error: "Sign in required" }), { status: 401 });
			return Response.json(state({ status: "idle", revision: 1 }));
		};
		const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const host = await mount(<UpdateSettings {...props} />);
		await tick();
		await click(q(host, "update-button")); await tick();
		assert.equal(q(host, "update-description")!.textContent, "Couldn’t check for updates. Try again later.");
		await unmountAllRoots();
		globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "POST") throw new TypeError("Failed to fetch");
			return Response.json(state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", revision: 1 }));
		};
		const offered = await mount(<UpdateSettings {...props} />);
		await tick();
		await click(q(offered, "update-button")); await tick();
		assert.equal(q(offered, "update-description")!.textContent, "Couldn’t download the update. Try again.");
		assert.equal(q(document, "toast"), null);
	});

	it("a self-hosted server's Install that can't be sent says so in the row", async () => {
		globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === "POST") return new Response(JSON.stringify({ error: "Sign in required" }), { status: 401 });
			if (String(input) === "/api/updates/running") return Response.json({ items: [] });
			return Response.json(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
		};
		const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const host = await mount(<UpdateSettings {...props} />);
		await tick();
		await click(q(host, "update-button")); await click(q(document, "install-update-confirm")); await tick();
		assert.equal(q(host, "update-description")!.textContent, "Couldn’t install the update.");
		assert.equal(inert(q(host, "update-button")), false, "Install can be pressed again");
		assert.equal(q(document, "toast"), null);
	});

	it("Cancel in the confirm dialog installs nothing", async () => {
		const b = bridge(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
		const host = await mount(<UpdateSettings {...props} />);
		await click(q(host, "update-button"));
		await click(q(document, "install-update-cancel"));
		assert.equal(q(document, "install-update-title"), null);
		assert.equal(b.calls.install, 0);
		assert.equal(inert(q(host, "update-button")), false, "no longer pending");
	});

	it("bridge command rejection is handled without exposing raw diagnostics", async () => {
		const b = bridge(); b.failCheck(); const host = await mount(<UpdateSettings {...props} />);
		await click(q(host, "update-button"));
		assert.equal(b.calls.check, 1);
		assert.ok(!host.textContent!.includes("sensitive"));
	});

	it("late Settings and pill subscribers recover the staged update without an event", async () => {
		const b = bridge(state({ status: "downloaded", version: "0.3.8", revision: 5 }));
		const host = await mount(<><UpdateSettings {...props} /><SidebarUpdatePill /></>);
		assert.equal(q(host, "update-button")!.textContent, "Install"); assert.ok(q(host, "update-pill"));
		assert.equal(q(host, "update-pill")!.getAttribute("aria-label"), "Update 0.3.8 downloaded. Click to restart and install.");
		await click(q(host, "update-pill"));
		assert.equal(b.calls.install, 0, "the pill confirms first");
		await click(q(document, "install-update-confirm")); assert.equal(b.calls.install, 1);
		assert.equal(b.calls.check, 0);
	});

	it("the update control follows T3's states: check, unavailable, then download, downloading, install", async () => {
		const b = bridge(); const host = await mount(<SidebarUpdatePill />);
		const pill = () => q(host, "update-pill")!;
		for (const [revision, status] of [[1, "idle"], [2, "up-to-date"], [3, "error"]] as const) {
			await b.push(state({ status, revision }));
			assert.equal(pill().getAttribute("data-action"), "check", status);
			assert.equal(pill().getAttribute("aria-label"), "Check for updates", status);
			assert.equal(pill().getAttribute("aria-disabled"), null, status);
		}
		await b.push(state({ status: "disabled", revision: 4 }));
		assert.equal(pill().getAttribute("data-action"), "unavailable");
		assert.equal(pill().getAttribute("aria-label"), "Updates unavailable: Automatic updates are not available in this build.");
		assert.equal(pill().getAttribute("aria-disabled"), "true");
		assert.match(pill().className, /opacity-60/);
		await click(pill()); assert.equal(b.calls.check, 0, "unavailable does nothing");
		await b.push(state({ status: "available", version: "0.3.8", revision: 6 }));
		assert.equal(pill().getAttribute("data-action"), "download");
		assert.equal(pill().getAttribute("aria-label"), "Update 0.3.8 ready to download");
		await click(pill()); assert.equal(b.calls.download, 1);
		await b.push(state({ status: "downloading", version: "0.3.8", revision: 7 }));
		assert.equal(pill().getAttribute("data-action"), "downloading");
		assert.equal(pill().getAttribute("aria-label"), "Downloading update");
		assert.equal(pill().getAttribute("aria-disabled"), "true");
		await click(pill()); assert.equal(b.calls.download, 1);
		await b.push(state({ status: "downloaded", version: "0.3.8", revision: 8 }));
		assert.equal(pill().getAttribute("data-action"), "install");
		assert.equal(b.calls.check, 0, "nothing here checked on its own");
	});

	it("while downloading, T3's ring fills around the arrow and the label says how far (floored); unknown size is empty and plain", async () => {
		assert.equal(downloadingTooltip(42.9), "Downloading update (42%)");
		assert.equal(downloadingTooltip(0), "Downloading update (0%)");
		assert.equal(downloadingTooltip(null), "Downloading update");
		assert.equal(downloadingTooltip(undefined), "Downloading update");
		const full = 2 * Math.PI * 14;
		assert.equal(downloadRingOffset(null), full, "unknown: empty ring");
		assert.equal(downloadRingOffset(100), 0);
		assert.equal(downloadRingOffset(150), 0, "clamped");
		const b = bridge(); const host = await mount(<SidebarUpdatePill />);
		const pill = () => q(host, "update-pill")!;
		const offset = () => Number(pill().querySelectorAll("circle")[1]!.getAttribute("stroke-dashoffset"));
		await b.push(state({ status: "downloading", version: "0.3.8", revision: 1, downloadPercent: null }));
		assert.equal(pill().getAttribute("aria-label"), "Downloading update");
		assert.ok(pill().querySelector(".lucide-download"), "the download arrow stays inside the ring");
		assert.equal(offset(), full);
		await b.push(state({ status: "downloading", version: "0.3.8", revision: 2, downloadPercent: 0 }));
		assert.equal(pill().getAttribute("aria-label"), "Downloading update (0%)");
		const ring = pill().querySelectorAll("circle")[1]!;
		await b.push(state({ status: "downloading", version: "0.3.8", revision: 3, downloadPercent: 37.6 }));
		assert.equal(pill().getAttribute("aria-label"), "Downloading update (37%)");
		assert.ok(Math.abs(offset() - full * (1 - 0.376)) < 1e-9);
		assert.equal(pill().querySelectorAll("circle")[1], ring, "the same ring moves, so the 300 ms transition plays");
		assert.match(ring.getAttribute("class") ?? "", /transition-\[stroke-dashoffset\] duration-300 ease-out motion-reduce:transition-none/);
		assert.match(pill().querySelectorAll("circle")[0]!.getAttribute("class") ?? "", /stroke-current\/22/, "the track at 22%");
		assert.equal(pill().getAttribute("aria-disabled"), "true");
		await b.push(state({ status: "downloading", version: "0.3.8", revision: 4, downloadPercent: 100, preparing: true }));
		assert.equal(pill().getAttribute("aria-label"), "Preparing update", "every byte is in: checked and unpacked next");
		assert.equal(offset(), 0, "a full ring");
		assert.equal(pill().getAttribute("aria-disabled"), "true");
		assert.equal(updateButtonTooltip(state({ status: "downloading", version: "0.3.8", preparing: true })), "Preparing update", "Settings' tooltip says so too");
		assert.equal(updateControlTooltip(state({ status: "downloading", preparing: true }), "downloading"), "Preparing update");
		await b.push(state({ status: "downloaded", version: "0.3.8", revision: 5 }));
		assert.equal(pill().querySelector("circle"), null, "no ring once downloaded");
	});

	it("clicking checks only, and the spin lasts at least one full turn, then stops at a turn boundary once the check ends", async () => {
		const b = bridge(); const host = await mount(<SidebarUpdatePill />);
		const pill = () => q(host, "update-pill")!;
		const icon = () => q(host, "update-control-refresh-icon")!;
		const turn = async () => { await act(async () => { icon().dispatchEvent(new window.Event("animationiteration", { bubbles: true })); }); };
		await click(pill());
		assert.equal(b.calls.check, 1); assert.equal(b.calls.download, 0); assert.equal(b.calls.install, 0);
		assert.equal(pill().getAttribute("data-action"), "checking", "a check that ends at once still spins its first turn");
		assert.equal(pill().getAttribute("aria-label"), "Checking for updates…");
		assert.equal(pill().getAttribute("aria-disabled"), "true");
		assert.equal(icon().getAttribute("data-spinning"), "true");
		assert.match(icon().getAttribute("class") ?? "", /motion-safe:animate-spin/);
		await click(pill()); assert.equal(b.calls.check, 1, "disabled while spinning");
		await turn();
		assert.equal(pill().getAttribute("data-action"), "check", "stops at the turn boundary");
		assert.equal(icon().getAttribute("data-spinning"), null);

		await b.push(state({ status: "checking", revision: 2 }));
		await turn();
		assert.equal(icon().getAttribute("data-spinning"), "true", "keeps turning while the check runs");
		await b.push(state({ status: "up-to-date", revision: 3 }));
		assert.equal(icon().getAttribute("data-spinning"), "true", "finishes the turn it is in");
		await turn();
		assert.equal(pill().getAttribute("data-action"), "check");
		assert.equal(pill().getAttribute("aria-label"), "Check for updates");
	});

	// Owner decision 2026-11-19 (docs/specs/update-control.md, Restarting).
	it("after Install and restart the button greys out, spins and reads Restarting to install X… until the restart; a failure gives the normal button back", async () => {
		const b = bridge(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
		const host = await mount(<SidebarUpdatePill />);
		const pill = () => q(host, "update-pill")!;
		const icon = () => q(host, "update-control-restart-icon")!;
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(pill().getAttribute("data-action"), "install");
		assert.equal(icon().getAttribute("data-spinning"), null, "no spin before the confirm");
		await click(pill());
		await click(q(document, "install-update-confirm"));
		assert.equal(b.calls.install, 1);
		assert.equal(pill().getAttribute("data-action"), "restarting");
		assert.equal(pill().getAttribute("aria-label"), "Restarting to install 0.3.8…");
		assert.equal(pill().getAttribute("aria-disabled"), "true");
		assert.match(pill().className, /opacity-60/);
		assert.match(pill().className, /cursor-not-allowed/);
		assert.equal(icon().getAttribute("data-spinning"), "true");
		assert.match(icon().getAttribute("class") ?? "", /motion-safe:animate-spin/);
		await click(pill());
		assert.equal(q(document, "install-update-title"), null, "a second click opens nothing");
		assert.equal(b.calls.install, 1);
		// The app's install found a newer build and couldn't download it: offered again, as before.
		await b.push(state({ status: "available", version: "0.3.9", revision: 2 }));
		assert.equal(pill().getAttribute("data-action"), "download");
		assert.equal(pill().getAttribute("aria-disabled"), null);
		await b.push(state({ status: "downloaded", version: "0.3.9", revision: 3 }));
		assert.equal(pill().getAttribute("data-action"), "install", "the earlier confirm doesn't carry over");
		assert.equal(pill().getAttribute("aria-disabled"), null);
	});

	it("on a self-hosted server: a refused install (error state) or a failed request gives the normal button back", async () => {
		const ready = state({ status: "downloaded", version: "0.3.8", revision: 1 });
		let answer: () => Response = () => Response.json({ ...ready, revision: 2, message: "Restarting to install version 0.3.8…" });
		const posts: string[] = [];
		globalThis.fetch = async (input, init) => {
			if (init?.method === "POST") { posts.push(String(input)); return answer(); }
			return String(input) === "/api/updates/running" ? Response.json({ items: [] }) : Response.json(ready);
		};
		const host = await mount(<SidebarUpdatePill />);
		const pill = () => q(host, "update-pill")!;
		const confirm = async () => {
			await click(pill());
			await click(q(document, "install-update-confirm"));
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		};
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await confirm();
		assert.deepEqual(posts, ["/api/updates/install"]);
		assert.equal(pill().getAttribute("data-action"), "restarting", "the server is restarting: it stays");
		assert.equal(pill().getAttribute("aria-label"), "Restarting to install 0.3.8…");
		for (const { root, host: old } of roots.splice(0)) { await act(async () => { root.unmount(); }); old.remove(); }

		answer = () => Response.json({ ...ready, revision: 2, status: "error", message: "Couldn't reach the launcher: gone" });
		const refused = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await click(q(refused, "update-pill"));
		await click(q(document, "install-update-confirm"));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(q(refused, "update-pill")!.getAttribute("data-action"), "check", "the existing error state: the check button");
		for (const { root, host: old } of roots.splice(0)) { await act(async () => { root.unmount(); }); old.remove(); }

		answer = () => new Response("nope", { status: 502 });
		const failed = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await click(q(failed, "update-pill"));
		await click(q(document, "install-update-confirm"));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(q(failed, "update-pill")!.getAttribute("data-action"), "install", "the request failed: Install again");
		assert.equal(q(failed, "update-pill")!.getAttribute("aria-disabled"), null);
	});

	it("from install with release notes to restarting, the same button stays mounted and keeps keyboard focus", async () => {
		const notes = [{ version: "0.3.8", items: ["A change"] }];
		bridge(state({ status: "downloaded", version: "0.3.8", revision: 1, releaseNotes: notes }));
		const host = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const before = q(host, "update-pill")!;
		// Keyboard focus (linkedom can't match :focus-visible).
		const matches = before.matches.bind(before);
		before.matches = (selector: string) => selector === ":focus-visible" || matches(selector);
		await act(async () => { before.focus(); });
		await click(before);
		await click(q(document, "install-update-confirm"));
		// The dialog hands focus back to its opener on the next tick.
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "restarting");
		// assert.ok, not assert.equal: a failing equal would print linkedom's whole node graph.
		assert.ok(q(host, "update-pill") === before, "not remounted");
		assert.ok(before.isConnected);
		assert.ok(document.activeElement === before, "focus is still on the button");
	});

	it("from download with release notes to downloading, the same button stays mounted with focus on it", async () => {
		const b = bridge(state({ status: "available", version: "0.3.8", revision: 1, releaseNotes: [{ version: "0.3.8", items: ["A change"] }] }));
		const host = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const before = q(host, "update-pill")!;
		const matches = before.matches.bind(before);
		before.matches = (selector: string) => selector === ":focus-visible" || matches(selector);
		await act(async () => { before.focus(); });
		await click(before);
		assert.equal(b.calls.download, 1);
		await b.push(state({ status: "downloading", version: "0.3.8", revision: 2 }));
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "downloading");
		assert.ok(q(host, "update-pill") === before, "not remounted");
		assert.ok(document.activeElement === before);
	});

	it("an install the app turns down (an Update everything run owns the updater), or a bridge without installUpdate, never renders Restarting", async () => {
		const b = bridge(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
		let answer = deferred<boolean>();
		window.lh!.installUpdate = () => { b.calls.install++; return answer.promise; };
		const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
		const watch = async () => {
			const host = await mount(<SidebarUpdatePill />);
			await settle();
			const pill = q(host, "update-pill")!;
			// Every value React writes to this button (it stays the same element), so even one render shows.
			const shown: string[] = [];
			const setAttribute = pill.setAttribute.bind(pill);
			pill.setAttribute = (name: string, value: string) => { if (name === "data-action" || name === "aria-label") shown.push(value); setAttribute(name, value); };
			await click(pill);
			await click(q(document, "install-update-confirm"));
			return { pill, shown };
		};
		const first = await watch();
		assert.equal(b.calls.install, 1);
		assert.equal(first.pill.getAttribute("data-action"), "install", "while the app answers: the normal button");
		assert.equal(first.pill.getAttribute("aria-disabled"), null);
		answer.resolve(false);
		await settle();
		assert.equal(first.pill.getAttribute("data-action"), "install", "main ignored it");
		assert.equal(first.pill.getAttribute("aria-disabled"), null);
		assert.ok(!first.shown.some((value) => value === "restarting" || value.startsWith("Restarting")), `never Restarting: ${first.shown.join(", ")}`);
		for (const { root, host: old } of roots.splice(0)) { await act(async () => { root.unmount(); }); old.remove(); }

		delete window.lh!.installUpdate;
		const bare = await watch();
		await settle();
		assert.equal(bare.pill.getAttribute("data-action"), "install");
		assert.ok(!bare.shown.includes("restarting"));
		for (const { root, host: old } of roots.splice(0)) { await act(async () => { root.unmount(); }); old.remove(); }

		answer = deferred<boolean>();
		window.lh!.installUpdate = () => { b.calls.install++; return answer.promise; };
		const accepted = await watch();
		assert.equal(accepted.pill.getAttribute("data-action"), "install", "not before the app's yes");
		answer.resolve(true);
		await settle();
		assert.equal(accepted.pill.getAttribute("data-action"), "restarting");
	});

	it("an install the desktop bridge throws on never rejects; the button is Install again", async () => {
		bridge(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
		window.lh!.installUpdate = () => { throw new Error("bridge gone"); };
		const host = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await click(q(host, "update-pill"));
		await click(q(document, "install-update-confirm"));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "install");
		assert.equal(q(host, "update-pill")!.getAttribute("aria-disabled"), null);
	});

	it("under reduced motion the restarting arrow doesn't spin; it is still grey, disabled and labeled", async () => {
		const query = { matches: true, addEventListener() {}, removeEventListener() {} };
		Object.defineProperty(dom.window, "matchMedia", { configurable: true, writable: true, value: () => query });
		try {
			bridge(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
			const host = await mount(<SidebarUpdatePill />);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
			await click(q(host, "update-pill"));
			await click(q(document, "install-update-confirm"));
			const pill = q(host, "update-pill")!;
			assert.equal(pill.getAttribute("data-action"), "restarting");
			assert.equal(pill.getAttribute("aria-disabled"), "true");
			assert.equal(pill.getAttribute("aria-label"), "Restarting to install 0.3.8…");
			const icon = q(host, "update-control-restart-icon")!;
			assert.equal(icon.getAttribute("data-spinning"), null);
			assert.doesNotMatch(icon.getAttribute("class") ?? "", /animate-spin/);
		} finally {
			delete (dom.window as { matchMedia?: unknown }).matchMedia;
		}
	});

	it("a server newer than the page reloads it by itself, even with unsent text; the button stays as the fallback and asks first", async () => {
		const b = bridge(state({ status: "up-to-date", revision: 1, runningVersion: "0.6.1-nightly.20261118.65" }));
		const composer = document.createElement("div"); composer.setAttribute("data-testid", "composer");
		composer.innerHTML = '<div role="textbox" contenteditable="true">half a question</div>'; document.body.append(composer);
		let reloads = 0;
		try {
			const host = await mount(<SidebarUpdatePill pageVersion="0.6.1-nightly.20261118.64" reload={() => { reloads++; }} />);
			const pill = () => q(host, "update-pill")!;
			assert.equal(reloads, 1, "reloads by itself, unsent text or not");
			assert.equal(q(document, "reload-confirm-dialog"), null, "no confirm for the automatic reload");
			assert.equal(pill().getAttribute("data-action"), "reload");
			assert.equal(pill().getAttribute("aria-label"), "Updated to 0.6.1-nightly.20261118.65. Click to reload.");
			await b.push(state({ status: "up-to-date", revision: 2, runningVersion: "0.6.1-nightly.20261118.65" }));
			assert.equal(reloads, 1, "once per version");

			// The fallback button: unsent text asks first.
			await click(pill());
			assert.equal(reloads, 1, "asks first");
			assert.equal(q(document, "reload-confirm-title")!.textContent, "You have an unsent message. Reload anyway?");
			await click(q(document, "reload-confirm-cancel")); assert.equal(reloads, 1);
			assert.equal(q(document, "reload-confirm-dialog"), null);
			await click(pill()); await click(q(document, "reload-confirm-reload")); assert.equal(reloads, 2);
		} finally { composer.remove(); }
		await click(q(document, "update-pill")); assert.equal(reloads, 3, "no unsent text: the button reloads at once");
		assert.equal(b.calls.check, 0);

		await b.push(state({ status: "up-to-date", revision: 3, runningVersion: "0.6.1-nightly.20261118.64" }));
		assert.equal(q(document, "update-pill")!.getAttribute("data-action"), "check", "same version as the page: no reload");
	});

	it("reloads by itself at most once per server version per tab, so a page that stays stale keeps the button instead of looping", async () => {
		const b = bridge(state({ status: "up-to-date", revision: 1, runningVersion: "0.6.1-nightly.20261118.65" }));
		let reloads = 0;
		await mount(<SidebarUpdatePill pageVersion="0.6.1-nightly.20261118.64" reload={() => { reloads++; }} />);
		assert.equal(reloads, 1);
		for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); }
		// The reloaded page still runs .64 code (a stale cache): same tab, same server version.
		const host = await mount(<SidebarUpdatePill pageVersion="0.6.1-nightly.20261118.64" reload={() => { reloads++; }} />);
		assert.equal(reloads, 1, "no second automatic reload for .65");
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "reload", "the button stays");
		// A later, newer server version reloads by itself again.
		await b.push(state({ status: "up-to-date", revision: 2, runningVersion: "0.6.1-nightly.20261118.66" }));
		assert.equal(reloads, 2);
	});

	it("a stale tab never reloads twice for a version, even when the server goes back and forth (.73, .74, .73)", async () => {
		const b = bridge(state({ status: "up-to-date", revision: 1, runningVersion: "0.6.1-nightly.20261118.73" }));
		let reloads = 0;
		const host = await mount(<SidebarUpdatePill pageVersion="0.6.1-nightly.20261118.72" reload={() => { reloads++; }} />);
		assert.equal(reloads, 1, ".73: reloads");
		await b.push(state({ status: "up-to-date", revision: 2, runningVersion: "0.6.1-nightly.20261118.74" }));
		assert.equal(reloads, 2, ".74: reloads");
		await b.push(state({ status: "up-to-date", revision: 3, runningVersion: "0.6.1-nightly.20261118.73" }));
		assert.equal(reloads, 2, ".73 again: no second automatic reload");
		await b.push(state({ status: "up-to-date", revision: 4, runningVersion: "0.6.1-nightly.20261118.74" }));
		assert.equal(reloads, 2, ".74 again: none either");
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "reload", "the button stays");
		assert.deepEqual(JSON.parse(tabStorage.get("lh-auto-reloaded-versions")!), ["0.6.1-nightly.20261118.73", "0.6.1-nightly.20261118.74"]);
	});

	it("a page without an exact build version never reloads by itself", async () => {
		bridge(state({ status: "up-to-date", revision: 1, runningVersion: "0.6.1-nightly.20261118.65" }));
		let reloads = 0;
		await mount(<SidebarUpdatePill pageVersion="" reload={() => { reloads++; }} />);
		assert.equal(reloads, 0);
	});

	it("without usable sessionStorage it never reloads by itself, only on a click", async () => {
		Object.defineProperty(dom.window, "sessionStorage", { configurable: true, get() { throw new Error("blocked"); } });
		bridge(state({ status: "up-to-date", revision: 1, runningVersion: "0.6.1-nightly.20261118.65" }));
		let reloads = 0;
		const host = await mount(<SidebarUpdatePill pageVersion="0.6.1-nightly.20261118.64" reload={() => { reloads++; }} />);
		assert.equal(reloads, 0);
		await click(q(host, "update-pill")); assert.equal(reloads, 1);
	});

	it("after a rollback (server older than the page) it does not reload by itself; the button offers it with its own wording", async () => {
		bridge(state({ status: "error", revision: 1, runningVersion: "0.6.1-nightly.20261118.64" }));
		let reloads = 0;
		const host = await mount(<SidebarUpdatePill pageVersion="0.6.1-nightly.20261118.65" reload={() => { reloads++; }} />);
		assert.equal(reloads, 0, "no automatic reload after a rollback");
		const pill = q(host, "update-pill")!;
		assert.equal(pill.getAttribute("data-action"), "reload");
		assert.equal(pill.getAttribute("aria-label"), "Server is on 0.6.1-nightly.20261118.64. Click to reload.");
		await click(pill); assert.equal(reloads, 1);
	});

	it("unsent text in any editable text field asks first; read-only, disabled, hidden and search boxes don't", () => {
		const box = document.createElement("div");
		const field = (html: string) => { box.innerHTML = html; return hasUnsentMessage(box); };
		assert.equal(field('<textarea aria-label="Side question">why?</textarea>'), true, "the side-question box (a textarea)");
		assert.equal(field('<textarea>  </textarea>'), false, "whitespace only");
		assert.equal(field('<input type="text" value="a comment">'), true, "a text input");
		assert.equal(field('<input value="no type is text">'), true);
		assert.equal(field('<div role="textbox" contenteditable="true">a draft</div>'), true, "a PathInput");
		assert.equal(field('<textarea readonly>shown text</textarea>'), false, "read-only");
		assert.equal(field('<input type="text" disabled value="x">'), false, "disabled");
		assert.equal(field('<div hidden><textarea>x</textarea></div>'), false, "hidden");
		assert.equal(field('<input type="text" placeholder="Search…" value="algebra">'), false, "a search box");
		assert.equal(field('<input placeholder="Find in session…" value="x">'), false, "a find box");
		assert.equal(field('<input type="search" value="x">'), false, "type=search");
		assert.equal(field('<input type="checkbox" value="on">'), false, "not a text field");
		assert.equal(field('<input type="number" value="3">'), false);
		assert.equal(field('<div role="textbox" contenteditable="false">x</div>'), false);
	});

	it("the pill's hover shows T3-style notes: What's changed, Changes in X, release links", async () => {
		const notes = [
			{ version: "0.3.9", items: ["**Cards.** Practice with cards.", "Plain item"] },
			{ version: "0.3.8", items: ["Older change"] },
		];
		bridge(state({ status: "downloaded", version: "0.3.9", revision: 1, releaseNotes: notes, omittedReleaseCount: 2 }));
		const host = await mount(<SidebarUpdatePill />);
		const pill = q(host, "update-pill")!;
		await act(async () => { pill.dispatchEvent(new window.Event("pointerover", { bubbles: true })); pill.dispatchEvent(new window.Event("pointerenter")); });
		const popover = q(document, "update-pill-notes");
		assert.ok(popover, "hover opens the notes");
		const headings = [...popover!.querySelectorAll("h3")].map((h) => h.textContent);
		assert.deepEqual(headings, ["What's changed", "Changes in 0.3.8"]);
		assert.equal(popover!.querySelector("strong")!.textContent, "Cards.");
	});

	it("T3's retry tooltips and actions: a failed download downloads again, a failed install installs again, an install that didn't apply says so", () => {
		const failedDownload = state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", downloadedVersion: null, errorContext: "download", canRetry: true });
		assert.equal(resolveUpdateControl(failedDownload, { pageVersion: "" }), "download");
		assert.equal(updateControlTooltip(failedDownload, "download"), "Download failed for 0.3.8. Click to retry.");
		const updaterErrorDownload = { ...failedDownload, status: "error" as const };
		assert.equal(resolveUpdateControl(updaterErrorDownload, { pageVersion: "" }), "download", "an updater error with the download context too");
		assert.equal(updateControlTooltip(updaterErrorDownload, "download"), "Download failed for 0.3.8. Click to retry.");
		const failedInstall = state({ status: "error", version: "0.3.8", availableVersion: "0.3.8", downloadedVersion: "0.3.8", errorContext: "install", canRetry: true });
		assert.equal(resolveUpdateControl(failedInstall, { pageVersion: "" }), "install");
		assert.equal(updateControlTooltip(failedInstall, "install"), "Install failed for 0.3.8. Click to retry.");
		const errorKeptDownload = { ...failedInstall, errorContext: null };
		assert.equal(resolveUpdateControl(errorKeptDownload, { pageVersion: "" }), "install");
		assert.equal(updateControlTooltip(errorKeptDownload, "install"), "Update 0.3.8 downloaded. Click to restart and install.");
		const notApplied = state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", downloadedVersion: null, notAppliedVersion: "0.3.8" });
		assert.equal(updateControlTooltip(notApplied, "download"), "Update 0.3.8 did not apply. Click to retry.");
		assert.equal(updateControlTooltip({ ...notApplied, status: "downloaded", downloadedVersion: "0.3.8" }, "install"), "Update 0.3.8 did not apply. Click to retry.");
		assert.equal(retryTooltip({ ...notApplied, availableVersion: "0.3.9", version: "0.3.9" }), null, "a newer offer is just an offer");
		// A check failure, or no T3 fields at all (the self-hosted server's state), keeps the plain lines.
		assert.equal(resolveUpdateControl(state({ status: "error", errorContext: "check", canRetry: true }), { pageVersion: "" }), "check");
		assert.equal(updateControlTooltip(state({ status: "available", version: "0.3.8" }), "download"), "Update 0.3.8 ready to download");
		assert.equal(updateControlTooltip(state({ status: "downloaded", version: "0.3.8" }), "install"), "Update 0.3.8 downloaded. Click to restart and install.");
	});

	it("an install that fails before the quit (T3's recovery) leaves Restarting for Install, and Settings offers Install", async () => {
		const b = bridge(state({ status: "downloaded", version: "0.3.8", revision: 1, availableVersion: "0.3.8", downloadedVersion: "0.3.8" }));
		const host = await mount(<><SidebarUpdatePill /><UpdateSettings {...props} /></>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await click(q(host, "update-pill"));
		await click(q(document, "install-update-confirm"));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "restarting");
		await b.push(state({ status: "downloaded", version: "0.3.8", revision: 2, availableVersion: "0.3.8", downloadedVersion: "0.3.8", errorContext: "install", canRetry: true, message: "Couldn’t install the update." }));
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "install", "not stuck on Restarting");
		assert.equal(q(host, "update-pill")!.getAttribute("aria-label"), "Update 0.3.8 downloaded. Click to restart and install.", "T3's line for that state");
		assert.equal(q(host, "update-button")!.textContent, "Install", "Settings shows Install");
	});

	it("the notes popover heads a retry with its own line, not Update ready to download", async () => {
		const notes = [{ version: "0.3.8", items: ["A change"] }];
		bridge(state({ status: "available", version: "0.3.8", revision: 1, availableVersion: "0.3.8", errorContext: "download", canRetry: true, releaseNotes: notes }));
		const host = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await hover(q(host, "update-pill")!);
		assert.equal(q(document, "update-notes-header")?.textContent, "Download failed for 0.3.8. Click to retry.");
		assert.equal(shownReleaseNotes(state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", notAppliedVersion: "0.3.8", releaseNotes: notes }), "download")?.available, false, "did not apply too");
		assert.equal(shownReleaseNotes(state({ status: "available", version: "0.3.8", availableVersion: "0.3.8", releaseNotes: notes }), "download")?.available, true);
	});

	it("a failed install's button opens the install confirm again", async () => {
		const b = bridge(state({ status: "error", version: "0.3.8", revision: 1, availableVersion: "0.3.8", downloadedVersion: "0.3.8", errorContext: "install", canRetry: true }));
		const host = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(q(host, "update-pill")!.getAttribute("aria-label"), "Install failed for 0.3.8. Click to retry.");
		await click(q(host, "update-pill"));
		assert.ok(q(document, "install-update-dialog"), "the confirm opens");
		await click(q(document, "install-update-confirm"));
		assert.equal(b.calls.install, 1);
	});

	it("T3's hover rule: every state about an offered update shows its notes when there are any; the others keep the tooltip", async () => {
		const notes = [{ version: "0.3.8", items: ["A change"] }];
		const cases: Array<[string, Partial<UpdateState>, boolean]> = [
			["download", { status: "available", version: "0.3.8" }, true],
			["downloading", { status: "downloading", version: "0.3.8", downloadPercent: 30 }, true],
			["install", { status: "downloaded", version: "0.3.8" }, true],
			["check", { status: "up-to-date" }, false],
			["unavailable", { status: "disabled" }, false],
			["dismiss-notice", { status: "up-to-date", notice: { kind: "rolled-back", version: "0.3.8", text: "Rolled back to 0.3.7.", at: 1 } }, false],
		];
		for (const [action, over, showsNotes] of cases) {
			bridge(state({ revision: 1, releaseNotes: notes, ...over }));
			const host = await mount(<SidebarUpdatePill />);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
			const pill = q(host, "update-pill")!;
			assert.equal(pill.getAttribute("data-action"), action);
			await hover(pill);
			assert.equal(!!q(document, "update-pill-notes"), showsNotes, `${action}: notes`);
			assert.equal(await plainTooltipOpens(pill), !showsNotes, `${action}: the plain tooltip`);
			const { root } = roots.pop()!; await act(async () => { root.unmount(); }); host.remove();
		}
		// The same states with no notes: the plain tooltip, never an empty popover.
		bridge(state({ status: "available", version: "0.3.8", revision: 1 }));
		const plain = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await hover(q(plain, "update-pill")!);
		assert.ok(!q(document, "update-pill-notes"));
		assert.equal(await plainTooltipOpens(q(plain, "update-pill")!), true);
	});

	it("after Install and restart the notes still show on hover, as T3's do while its action is pending", async () => {
		const notes = [{ version: "0.3.8", items: ["A change"] }];
		bridge(state({ status: "downloaded", version: "0.3.8", revision: 1, releaseNotes: notes }));
		const host = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await click(q(host, "update-pill"));
		await click(q(document, "install-update-confirm"));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
		const pill = q(host, "update-pill")!;
		assert.equal(pill.getAttribute("data-action"), "restarting");
		await hover(pill);
		assert.ok(q(document, "update-pill-notes"));
		assert.equal(q(document, "update-pill-notes")!.firstElementChild!.textContent, "Restarting to install 0.3.8…");
	});

	it("from the keyboard: Tab moves into the notes' links and through them, Shift+Tab goes back, Escape closes them onto the button", async () => {
		const notes = [{ version: "0.3.9", items: ["Newest"] }, { version: "0.3.8", items: ["Older"] }];
		bridge(state({ status: "downloaded", version: "0.3.9", revision: 1, releaseNotes: notes }));
		const host = await mount(<SidebarUpdatePill homepage="https://github.com/o/r" />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		// What reaches the window: the app's Tab (cycle text fields), Shift+Tab (thinking) and Escape (abort a turn).
		const reached: string[] = [];
		const onWindow = (event: Event) => { reached.push(`${(event as KeyboardEvent).shiftKey ? "Shift+" : ""}${(event as KeyboardEvent).key}`); };
		window.addEventListener("keydown", onWindow);
		try {
			const pill = keyboardFocusable(q(host, "update-pill")!);
			await act(async () => { pill.focus(); });
			assert.ok(q(document, "update-pill-notes"), "keyboard focus opens the notes");
			await key(pill, "Tab");
			const links = [...q(document, "update-pill-notes")!.querySelectorAll("a")];
			assert.equal(links.length, 2, "one release link per release");
			assert.ok(document.activeElement === links[0], "Tab is on the first link");
			let leaked = 0;
			const onBody = () => { leaked++; };
			document.body.addEventListener("keydown", onBody);
			try {
				for (const name of ["Enter", " ", "ArrowDown"]) await key(links[0]!, name);
				assert.equal(leaked, 0, "notes keep their keys from later listeners on the portal root");
			} finally { document.body.removeEventListener("keydown", onBody); }
			await key(links[0], "Tab");
			assert.ok(document.activeElement === links[1], "Tab moves to the next link");
			await key(links[1], "Tab", { shiftKey: true });
			assert.ok(document.activeElement === links[0], "Shift+Tab moves back");
			await key(links[0], "Tab", { shiftKey: true });
			assert.ok(document.activeElement === pill, "Shift+Tab from the first link is the button");
			assert.ok(q(document, "update-pill-notes"), "with the notes still open");
			assert.deepEqual(reached, [], "none of those reached the app's own Tab and Shift+Tab");

			await key(pill, "Tab");
			await key(links[0], "Escape");
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
			assert.ok(document.activeElement === pill, "Escape returns focus to the button");
			assert.ok(!q(document, "update-pill-notes"), "and the notes stay closed");
			assert.deepEqual(reached, [], "Escape never reaches the turn abort");

			// Escape on the button itself closes notes its focus opened.
			await act(async () => { pill.blur(); });
			await act(async () => { pill.focus(); });
			assert.ok(q(document, "update-pill-notes"));
			await key(pill, "Escape");
			assert.ok(!q(document, "update-pill-notes"));
			assert.deepEqual(reached, []);

			// Past the last link the notes close onto the button, and the app's Tab goes on.
			await key(pill, "Tab");
			const again = [...q(document, "update-pill-notes")!.querySelectorAll("a")];
			await key(again[0]!, "Tab");
			await key(again[1]!, "Tab");
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
			assert.ok(!q(document, "update-pill-notes"));
			assert.ok(document.activeElement === pill);
			assert.deepEqual(reached, ["Tab"]);
		} finally {
			window.removeEventListener("keydown", onWindow);
		}
	});

	it("Escape with focus in the composer closes hover-opened notes first, and reaches neither the field nor the turn abort", async () => {
		bridge(state({ status: "downloaded", version: "0.3.9", revision: 1, releaseNotes: [{ version: "0.3.9", items: ["Newest"] }] }));
		const fieldKeys: string[] = [];
		const host = await mount(<><SidebarUpdatePill /><textarea data-testid="composer" onKeyDown={(event) => fieldKeys.push(event.key)} /></>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const reached: string[] = [];
		const onWindow = (event: Event) => { reached.push((event as KeyboardEvent).key); };
		window.addEventListener("keydown", onWindow);
		// React's select plugin reads the selection on a field's keys (linkedom has none).
		const hadSelection = Object.getOwnPropertyDescriptor(dom.window, "getSelection");
		Object.assign(dom.window, { getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }) });
		try {
			const composer = q(host, "composer")!;
			await act(async () => { composer.focus(); });
			await hover(q(host, "update-pill")!);
			assert.ok(q(document, "update-pill-notes"), "the pointer opened the notes");
			await key(composer, "Escape");
			assert.ok(!q(document, "update-pill-notes"), "Escape closed them");
			assert.deepEqual([fieldKeys, reached], [[], []], "one Esc, one action: nothing else saw it");
			assert.ok(document.activeElement === composer, "focus stays in the composer");
			await key(composer, "Escape");
			assert.deepEqual([fieldKeys, reached], [["Escape"], ["Escape"]], "with the notes closed Escape is the app's again");
		} finally {
			window.removeEventListener("keydown", onWindow);
			if (hadSelection) Object.defineProperty(dom.window, "getSelection", hadSelection); else Reflect.deleteProperty(dom.window, "getSelection");
		}
	});

	it("Escape with a modifier from the composer closes hover-opened notes too, and never reaches the turn abort", async () => {
		bridge(state({ status: "downloaded", version: "0.3.9", revision: 1, releaseNotes: [{ version: "0.3.9", items: ["Newest"] }] }));
		const fieldKeys: string[] = [];
		const host = await mount(<><SidebarUpdatePill /><textarea data-testid="composer" onKeyDown={(event) => fieldKeys.push(event.key)} /></>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const reached: string[] = [];
		const onWindow = (event: Event) => { reached.push((event as KeyboardEvent).key); };
		window.addEventListener("keydown", onWindow);
		// React's select plugin reads the selection on a field's keys (linkedom has none).
		const hadSelection = Object.getOwnPropertyDescriptor(dom.window, "getSelection");
		Object.assign(dom.window, { getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }) });
		try {
			const composer = q(host, "composer")!;
			await act(async () => { composer.focus(); });
			for (const modifier of ["shiftKey", "altKey", "ctrlKey", "metaKey"] as const) {
				await hover(q(host, "update-pill")!);
				assert.ok(q(document, "update-pill-notes"), `${modifier}: the pointer opened the notes`);
				await key(composer, "Escape", { [modifier]: true });
				assert.ok(!q(document, "update-pill-notes"), `${modifier}+Escape closed the notes`);
				assert.deepEqual([fieldKeys, reached], [[], []], `${modifier}+Escape reached neither the field nor the turn abort`);
			}
		} finally {
			window.removeEventListener("keydown", onWindow);
			if (hadSelection) Object.defineProperty(dom.window, "getSelection", hadSelection); else Reflect.deleteProperty(dom.window, "getSelection");
		}
	});

	it("leaving the notes closes them after a mouse click on a link, but not while a link holds keyboard focus", async () => {
		bridge(state({ status: "downloaded", version: "0.3.9", revision: 1, releaseNotes: [{ version: "0.3.9", items: ["Newest"] }] }));
		const host = await mount(<SidebarUpdatePill homepage="https://github.com/o/r" />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const pill = q(host, "update-pill")!;
		const leave = async (element: Element) => {
			// React makes pointer leave from pointerout to an element outside.
			const out = Object.assign(new window.Event("pointerout", { bubbles: true, cancelable: true }), { pointerType: "mouse", relatedTarget: document.body });
			await act(async () => { element.dispatchEvent(out); await new Promise((resolve) => setTimeout(resolve, 200)); });
		};
		await hover(pill);
		const clicked = q(document, "update-pill-notes")!.querySelector("a")!;
		// A mouse click focuses the link without :focus-visible.
		clicked.matches = ((matches) => (selector: string) => selector !== ":focus-visible" && matches(selector))(clicked.matches.bind(clicked));
		await act(async () => { clicked.focus(); });
		await leave(q(document, "update-pill-notes")!);
		assert.ok(!q(document, "update-pill-notes"), "a clicked link doesn't hold the notes open");

		await hover(pill);
		const typed = keyboardFocusable(q(document, "update-pill-notes")!.querySelector("a")!);
		await act(async () => { typed.focus(); });
		await leave(q(document, "update-pill-notes")!);
		assert.ok(q(document, "update-pill-notes"), "keyboard focus in the notes holds them open");
	});

	it("notes that stop applying with focus in them hand focus back to the button; notes that start applying under keyboard focus open", async () => {
		const notes = [{ version: "0.3.9", items: ["Newest"] }];
		const b = bridge(state({ status: "available", version: "0.3.9", revision: 1, releaseNotes: notes }));
		const host = await mount(<SidebarUpdatePill homepage="https://github.com/o/r" />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const pill = keyboardFocusable(q(host, "update-pill")!);
		await act(async () => { pill.focus(); });
		await key(pill, "Tab");
		assert.ok(document.activeElement === q(document, "update-pill-notes")!.querySelector("a"));
		// The offer goes away (a check found nothing newer): no notes, and focus is not dropped.
		await b.push(state({ status: "up-to-date", revision: 2 }));
		assert.ok(!q(document, "update-pill-notes"));
		assert.ok(document.activeElement === pill, "focus is back on the button");
		// A new offer arrives while the button holds keyboard focus: its notes open, as T3's do.
		await b.push(state({ status: "available", version: "0.3.10", revision: 3, releaseNotes: [{ version: "0.3.10", items: ["Newer"] }] }));
		assert.ok(q(document, "update-pill-notes"), "the notes open under keyboard focus");
		assert.ok(q(document, "update-pill-notes")!.textContent!.includes("Newer"));
	});

	it("Escape belongs to a foreground layer (Settings, a dialog, a popover) over hover-opened notes: the layer closes, the notes stay", async () => {
		bridge(state({ status: "downloaded", version: "0.3.9", revision: 1, releaseNotes: [{ version: "0.3.9", items: ["Newest"] }] }));
		const closes: string[] = [];
		function Foreground() {
			const rootRef = React.useRef<HTMLDivElement>(null);
			useInteractionLayer({ kind: "modal", enabled: true, rootRef, onClose: (reason) => { closes.push(reason); return "handled-without-close"; } });
			return <div ref={rootRef} data-testid="foreground"><button type="button" data-testid="foreground-button">in the dialog</button></div>;
		}
		const host = await mount(<><SidebarUpdatePill /><Foreground /></>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await hover(q(host, "update-pill")!);
		assert.ok(q(document, "update-pill-notes"), "the pointer opened the notes");
		const inDialog = q(host, "foreground-button")!;
		await act(async () => { inDialog.focus(); });
		await key(inDialog, "Escape");
		assert.deepEqual(closes, ["escape"], "the foreground layer got its Escape");
		assert.ok(q(document, "update-pill-notes"), "the background notes stay open");
	});

	it("inside the notes Escape with a modifier closes them too, and never reaches the turn abort", async () => {
		bridge(state({ status: "downloaded", version: "0.3.9", revision: 1, releaseNotes: [{ version: "0.3.9", items: ["Newest"] }] }));
		const host = await mount(<SidebarUpdatePill homepage="https://github.com/o/r" />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const reached: string[] = [];
		const onWindow = (event: Event) => { reached.push(`${(event as KeyboardEvent).shiftKey ? "Shift+" : ""}${(event as KeyboardEvent).key}`); };
		window.addEventListener("keydown", onWindow);
		try {
			const pill = keyboardFocusable(q(host, "update-pill")!);
			await act(async () => { pill.focus(); });
			await key(pill, "Tab");
			const link = q(document, "update-pill-notes")!.querySelector("a")!;
			assert.ok(document.activeElement === link);
			await key(link, "Escape", { shiftKey: true });
			assert.ok(!q(document, "update-pill-notes"), "Shift+Escape closed the notes");
			assert.ok(document.activeElement === pill, "onto the button");
			assert.deepEqual(reached, [], "the abort shortcut never saw it");
		} finally {
			window.removeEventListener("keydown", onWindow);
		}
	});

	it("a plain tooltip closed while notes applied stays closed once they stop applying", async () => {
		const b = bridge(state({ status: "up-to-date", revision: 1 }));
		const host = await mount(<SidebarUpdatePill />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const pill = q(host, "update-pill")!;
		await hover(pill);
		assert.equal(await plainTooltipOpens(pill), true, "the plain tooltip opened");
		await b.push(state({ status: "available", version: "0.3.9", revision: 2, releaseNotes: [{ version: "0.3.9", items: ["Newest"] }] }));
		assert.equal(pill.getAttribute("data-state"), "closed", "the notes replace it");
		const out = Object.assign(new window.Event("pointerout", { bubbles: true, cancelable: true }), { pointerType: "mouse", relatedTarget: document.body });
		await act(async () => { pill.dispatchEvent(out); await new Promise((resolve) => setTimeout(resolve, 200)); });
		await b.push(state({ status: "up-to-date", revision: 3 }));
		assert.equal(q(host, "update-pill")!.getAttribute("data-state"), "closed", "the pointer left: no tooltip comes back");
	});

	it("without notes the pill leaves Tab and Escape to the app", async () => {
		bridge(state({ status: "downloaded", version: "0.3.9", revision: 1 }));
		const host = await mount(<SidebarUpdatePill homepage="https://github.com/o/r" />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const reached: string[] = [];
		const onWindow = (event: Event) => { reached.push((event as KeyboardEvent).key); };
		window.addEventListener("keydown", onWindow);
		try {
			const pill = keyboardFocusable(q(host, "update-pill")!);
			await act(async () => { pill.focus(); });
			await key(pill, "Tab");
			await key(pill, "Escape");
			assert.deepEqual(reached, ["Tab", "Escape"]);
		} finally {
			window.removeEventListener("keydown", onWindow);
		}
	});

	it("release note sections link each group's release with T3's labels, and the older ones", () => {
		const html = renderToStaticMarkup(<ReleaseNoteSections homepage="https://github.com/o/r" omittedReleaseCount={2}
			groups={[{ version: "0.3.9", items: ["a"] }, { version: "0.3.8", items: ["b", "c"], totalItems: 7 }, { version: "0.3.7", items: ["d"], totalItems: 2 }]} />);
		assert.ok(html.includes('href="https://github.com/o/r/releases/tag/v0.3.9"'));
		assert.ok(html.includes('href="https://github.com/o/r/releases/tag/v0.3.8"'));
		assert.equal(html.match(/View release on GitHub/g)?.length, 1, "every change shown: View release on GitHub");
		assert.ok(html.includes("5 more changes on GitHub"), "the rest of a cut release");
		assert.ok(html.includes("1 more change on GitHub"), "singular");
		assert.ok(html.includes('href="https://github.com/o/r/releases"'));
		assert.ok(html.includes("2 older releases on GitHub"));
		const one = renderToStaticMarkup(<ReleaseNoteSections homepage="https://github.com/o/r" omittedReleaseCount={1} groups={[{ version: "0.3.9", items: ["a"] }]} />);
		assert.ok(one.includes("1 older release on GitHub"));
	});

	it("a generated summary (T3's): its stats label the link, an intro replaces the items, the footer follows, and only older versions get an age heading", () => {
		const now = Date.parse("2026-11-20T12:00:00Z");
		const html = renderToStaticMarkup(<ReleaseNoteSections homepage="https://github.com/o/r" omittedReleaseCount={0} offeredVersion="0.3.9" now={now}
			groups={[
				{ version: "0.3.9", releasedAt: "2026-11-20T09:00:00Z", items: ["**Cards.** Practice with cards."], stats: "12 changes from 2 contributors", footer: "Plus 3 more bug fixes." },
				{ version: "0.3.8", releasedAt: "2026-11-18", items: ["hidden by the intro"], intro: "2 bug fixes.", stats: "2 changes from 1 contributor" },
				{ version: "0.3.7", items: ["plain"] },
			]} />);
		const text = parseHTML(`<div>${html}</div>`).document;
		const headings = [...text.querySelectorAll("h3")].map((h) => h.textContent);
		assert.deepEqual(headings, ["0.3.8 · 2d ago", "Changes in 0.3.7"], "no heading for the offered version's summary; an older summary reads version and age");
		const links = [...text.querySelectorAll("a")].map((a) => a.textContent);
		assert.deepEqual(links, ["12 changes from 2 contributors", "2 changes from 1 contributor", "View release on GitHub"]);
		assert.equal(text.querySelector("[data-testid='release-notes-footer']")?.textContent, "Plus 3 more bug fixes.");
		assert.equal(text.querySelector("[data-testid='release-notes-intro']")?.textContent, "2 bug fixes.");
		assert.ok(!html.includes("hidden by the intro"), "an intro shows instead of the items");
	});

	it("the old-client copy of a footer or intro shows once, as itself; a bullet with the same text elsewhere stays", () => {
		const footer = "Plus 2 more bug fixes.";
		const html = renderToStaticMarkup(<ReleaseNoteSections homepage="https://github.com/o/r" omittedReleaseCount={0}
			groups={[
				{ version: "0.3.9", items: ["**Cards.** Practice.", footer], footer },
				{ version: "0.3.8", items: ["3 bug fixes."], intro: "3 bug fixes.", stats: "3 changes from 1 contributor" },
				{ version: "0.3.7", items: [footer, "New feature.", footer], footer },
			]} />);
		const text = parseHTML(`<div>${html}</div>`).document;
		const sections = [...text.querySelectorAll("section")];
		assert.deepEqual([...sections[0]!.querySelectorAll("li")].map((li) => li.textContent), ["Cards. Practice."], "the footer copy isn't a bullet");
		assert.equal(sections[0]!.querySelector("[data-testid='release-notes-footer']")?.textContent, footer);
		assert.equal(sections[1]!.querySelectorAll("li").length, 0, "an intro-only release shows its paragraph, no list");
		assert.equal(sections[1]!.querySelector("[data-testid='release-notes-intro']")?.textContent, "3 bug fixes.");
		assert.deepEqual([...sections[2]!.querySelectorAll("li")].map((li) => li.textContent), [footer, "New feature."], "only the trailing copy goes");
		assert.deepEqual([...text.querySelectorAll("a")].map((a) => a.textContent), ["View release on GitHub", "3 changes from 1 contributor", "View release on GitHub"], "and no copy counts as a change left out");
	});

	it("an intro at its bound keeps T3's count once its copy is cut to 220 characters", () => {
		const intro = "y".repeat(600);
		const cut = `${"y".repeat(217)}...`;
		const html = renderToStaticMarkup(<ReleaseNoteSections homepage="https://github.com/o/r" omittedReleaseCount={0}
			// totalItems as main and the server set it: the intro, counted once before the cut.
			groups={[{ version: "0.3.9", items: [cut], intro, totalItems: 1 }, { version: "0.3.8", items: ["3 bug fixes."], intro: "3 bug fixes.", totalItems: 1 }]} />);
		const links = [...parseHTML(`<div>${html}</div>`).document.querySelectorAll("a")].map((a) => a.textContent);
		assert.deepEqual(links, ["1 more change on GitHub", "1 more change on GitHub"], "a long intro's cut copy counts like a short one's");
	});

	it("formatReleaseAge is T3's: feed times read 3h ago, build days read today or 2d ago, an unreadable time reads nothing", () => {
		const now = Date.parse("2026-11-20T12:00:00Z");
		assert.equal(formatReleaseAge("2026-11-20T11:59:30Z", now), "just now");
		assert.equal(formatReleaseAge("2026-11-20T11:55:00Z", now), "5m ago");
		assert.equal(formatReleaseAge("2026-11-20T09:00:00Z", now), "3h ago");
		assert.equal(formatReleaseAge("2026-11-17T12:00:00Z", now), "3d ago");
		assert.equal(formatReleaseAge("2026-11-21T00:00:00Z", now), "just now", "a clock behind the feed is not negative");
		assert.equal(formatReleaseAge("2026-11-20", now), "today");
		assert.equal(formatReleaseAge("2026-11-18", now), "2d ago");
		assert.equal(formatReleaseAge("2026-11-21", now), "today");
		assert.equal(formatReleaseAge("yesterday", now), "");
	});

	it("the popover's header: Update ready to download over X · age for an available update, else the hover text", () => {
		const now = Date.parse("2026-11-20T12:00:00Z");
		const groups = [{ version: "0.3.9", releasedAt: "2026-11-20T09:00:00Z", items: ["a"] }];
		const available = parseHTML(`<div>${renderToStaticMarkup(<UpdateReleaseNotes groups={groups} omittedReleaseCount={0} homepage="" offeredVersion="0.3.9" available title="Update 0.3.9 ready to download" now={now} />)}</div>`).document;
		assert.equal(available.querySelector("[data-testid='update-notes-header']")?.textContent, "Update ready to download0.3.9 · 3h ago");
		assert.equal(available.querySelector("[data-testid='update-notes-age']")?.textContent, "0.3.9 · 3h ago");
		const undated = parseHTML(`<div>${renderToStaticMarkup(<UpdateReleaseNotes groups={[{ version: "0.3.9", items: ["a"] }]} omittedReleaseCount={0} homepage="" offeredVersion="0.3.9" available title="" now={now} />)}</div>`).document;
		assert.equal(undated.querySelector("[data-testid='update-notes-age']")?.textContent, "0.3.9", "no time: the version alone");
		const downloaded = parseHTML(`<div>${renderToStaticMarkup(<UpdateReleaseNotes groups={groups} omittedReleaseCount={0} homepage="" offeredVersion="0.3.9" available={false} title="Update 0.3.9 downloaded. Click to restart and install." now={now} />)}</div>`).document;
		assert.equal(downloaded.querySelector("[data-testid='update-notes-header']")?.textContent, "Update 0.3.9 downloaded. Click to restart and install.");
	});

	it("a delayed older snapshot cannot overwrite a newer push in Settings or the banner", async () => {
		const snapshot = deferred<UpdateState>(); const b = bridge(state(), snapshot.promise);
		const host = await mount(<><UpdateSettings {...props} /><SidebarUpdatePill /></>);
		await b.push(state({ status: "downloaded", version: "0.3.8", revision: 4 }));
		await act(async () => { snapshot.resolve(state({ status: "checking", revision: 3 })); });
		assert.equal(q(host, "update-button")!.textContent, "Install"); assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "install");
	});

	it("snapshot rejection cannot erase an already received event and late callbacks are unsubscribed", async () => {
		const snapshot = deferred<UpdateState>(); const b = bridge(state(), snapshot.promise);
		const host = await mount(<UpdateSettings {...props} />);
		await b.push(state({ status: "downloaded", version: "0.3.8", revision: 1 }));
		await act(async () => { snapshot.reject(new Error("IPC disconnected")); });
		assert.equal(q(host, "update-button")!.textContent, "Install");
		const { root } = roots.pop()!; await act(async () => { root.unmount(); }); host.remove();
		assert.equal(b.listeners.size, 0);
	});

	it("snapshot rejection without an event shows T3's no-state row, never the error", async () => {
		const snapshot = deferred<UpdateState>(); bridge(state(), snapshot.promise);
		const host = await mount(<UpdateSettings {...props} />);
		await act(async () => { snapshot.reject(new Error("sensitive error")); });
		assert.equal(q(host, "update-description")!.textContent, "Current version of the application.");
		assert.equal(inert(q(host, "update-button")), true);
		assert.ok(!host.textContent!.includes("sensitive"));
	});
});

describe("the update control's toasts (T3's desktopUpdate.toast.tsx and SidebarUpdatePill.tsx)", () => {
	const toastTitles = () => [...document.querySelectorAll("[data-testid='toast-title']")].map((node) => node.textContent);
	const toastLines = () => [...document.querySelectorAll("[data-testid='toast-description']")].map((node) => node.textContent);
	const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
	// One pill and one toast region at a time: each case unmounts the one before.
	const unmountAll = async () => { for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); } };
	const pillWithToasts = async (initial: UpdateState) => {
		await unmountAll();
		await act(async () => { toastManager.clear(); });
		const b = bridge(initial);
		const host = await mount(<><SidebarUpdatePill /><Toaster /></>);
		await settle();
		return { b, host, pill: () => q(host, "update-pill")! };
	};
	const offered = state({ status: "available", version: "0.3.8", revision: 1, availableVersion: "0.3.8" });
	const downloaded = state({ status: "downloaded", version: "0.3.8", revision: 2, availableVersion: "0.3.8", downloadedVersion: "0.3.8" });

	it("Download: Update downloaded when it completes; Could not download update with the fixed message when it fails; Could not start update download when the bridge throws", async () => {
		const done = await pillWithToasts(offered);
		window.lh!.downloadUpdate = async () => ({ accepted: true, completed: true, state: downloaded });
		await click(done.pill()); await settle();
		assert.deepEqual(toastTitles(), ["Update downloaded"]);
		const failed = await pillWithToasts(offered);
		window.lh!.downloadUpdate = async () => ({ accepted: true, completed: false, state: { ...offered, errorContext: "download", message: "Couldn’t download the update. Try again." } });
		await click(failed.pill()); await settle();
		assert.deepEqual([toastTitles(), toastLines()], [["Could not download update"], ["Couldn’t download the update. Try again."]]);
		const threw = await pillWithToasts(offered);
		window.lh!.downloadUpdate = async () => { throw new Error("ipc /private/path"); };
		await click(threw.pill()); await settle();
		assert.deepEqual([toastTitles(), toastLines()], [["Could not start update download"], ["An unexpected error occurred."]], "never the raw error");
		const pulled = await pillWithToasts(offered);
		window.lh!.downloadUpdate = async () => ({ accepted: true, completed: false, state: state({ status: "up-to-date", revision: 3 }) });
		await click(pulled.pill()); await settle();
		assert.deepEqual(toastTitles(), [], "nothing to say when the release was pulled");
	});

	it("Check: Could not check for updates when no check ran or the bridge threw; nothing when it ran", async () => {
		const ran = await pillWithToasts(state({ status: "up-to-date", revision: 1 }));
		window.lh!.checkForUpdates = async () => ({ checked: true, state: state({ status: "up-to-date", revision: 2 }) });
		await click(ran.pill()); await settle();
		assert.deepEqual(toastTitles(), []);
		const skipped = await pillWithToasts(state({ status: "up-to-date", revision: 1 }));
		window.lh!.checkForUpdates = async () => ({ checked: false, state: state({ status: "up-to-date", revision: 2 }) });
		await click(skipped.pill()); await settle();
		assert.deepEqual([toastTitles(), toastLines()], [["Could not check for updates"], ["Automatic updates are not available in this build."]]);
		const threw = await pillWithToasts(state({ status: "up-to-date", revision: 1 }));
		window.lh!.checkForUpdates = async () => { throw new Error("raw diagnostics"); };
		await click(threw.pill()); await settle();
		assert.deepEqual([toastTitles(), toastLines()], [["Could not check for updates"], ["Update check failed."]]);
	});

	it("Install: a refused install shows Update downloaded, a bridge that throws Could not install update, and so does an install main recovered from", async () => {
		const refused = await pillWithToasts(downloaded);
		window.lh!.installUpdate = async () => false;
		await click(refused.pill()); await click(q(document, "install-update-confirm")); await settle();
		assert.deepEqual(toastTitles(), ["Update downloaded"]);
		const threw = await pillWithToasts(downloaded);
		window.lh!.installUpdate = async () => { throw new Error("raw"); };
		await click(threw.pill()); await click(q(document, "install-update-confirm")); await settle();
		assert.deepEqual([toastTitles(), toastLines()], [["Could not install update"], ["An unexpected error occurred."]]);
	});

	// main's claim: true once per key this "launch", whatever page or window asks (electron/main.cjs claimUpdateNotice).
	const launch = () => {
		const claimed = new Set<string>();
		return (key: string) => { const first = !claimed.has(key); claimed.add(key); return Promise.resolve(first); };
	};

	it("an install main recovered from says Could not install update from main's notice: after the reload too, and after an Install that downloaded first", async () => {
		await unmountAll();
		await act(async () => { toastManager.clear(); });
		const claim = launch();
		const recovered = { ...downloaded, revision: 3, errorContext: "install" as const, canRetry: true, message: "Couldn’t install the update.", installFailedNotice: 1 };
		// The page main reloads onto the restarted server reads the notice in its first snapshot.
		bridge(recovered); window.lh!.claimUpdateNotice = claim;
		await mount(<><UpdateLaunchNotice /><Toaster /></>);
		await settle();
		assert.deepEqual([toastTitles(), toastLines()], [["Could not install update"], ["Couldn’t install the update."]]);
		// Another reload (or a new local window) doesn't repeat it.
		await unmountAll(); await act(async () => { toastManager.clear(); });
		bridge(recovered); window.lh!.claimUpdateNotice = claim;
		await mount(<><UpdateLaunchNotice /><Toaster /></>);
		await settle();
		assert.deepEqual(toastTitles(), [], "once per launch");
		// An Install whose re-check downloaded a newer build first: the pill left Restarting, the notice still comes.
		await unmountAll(); await act(async () => { toastManager.clear(); });
		const b = bridge({ ...downloaded, status: "downloading", revision: 4, downloadedVersion: null, version: "0.3.9", availableVersion: "0.3.9" });
		window.lh!.claimUpdateNotice = claim;
		await mount(<><UpdateLaunchNotice /><Toaster /></>);
		await settle();
		await b.push({ ...recovered, revision: 5, version: "0.3.9", downloadedVersion: "0.3.9", availableVersion: "0.3.9", installFailedNotice: 2 });
		assert.deepEqual(toastTitles(), ["Could not install update"]);
	});

	it("Update did not apply: once per launch, by main's claim (a reload, a new port or a new window never repeats it), never on the self-hosted server", async () => {
		await unmountAll();
		await act(async () => { toastManager.clear(); });
		const claim = launch();
		const notApplied = state({ status: "available", version: "0.3.8", revision: 1, availableVersion: "0.3.8", notAppliedVersion: "0.3.8" });
		bridge(notApplied); window.lh!.claimUpdateNotice = claim;
		await mount(<><UpdateLaunchNotice current="0.3.7" /><Toaster /></>);
		await settle();
		assert.deepEqual([toastTitles(), toastLines()], [["Update did not apply"], ["LearnHarness is still on 0.3.7. Install 0.3.8 again from the update button."]]);
		// A reload, the restarted server's new port, or a new local window: a fresh page, the same launch.
		tabStorage.clear();
		await unmountAll(); await act(async () => { toastManager.clear(); });
		bridge(notApplied); window.lh!.claimUpdateNotice = claim;
		await mount(<><UpdateLaunchNotice current="0.3.7" /><Toaster /></>);
		await settle();
		assert.deepEqual(toastTitles(), [], "not again this launch");
		// A bridge without the claim says nothing rather than repeating it.
		await unmountAll();
		bridge(notApplied);
		await mount(<><UpdateLaunchNotice current="0.3.7" /><Toaster /></>);
		await settle();
		assert.deepEqual(toastTitles(), []);
		await act(async () => { toastManager.clear(); });
		delete window.lh;
		globalThis.fetch = async () => Response.json({ ...notApplied, revision: 5 });
		await unmountAll();
		await mount(<><UpdateLaunchNotice current="0.3.7" /><Toaster /></>);
		await settle();
		assert.deepEqual(toastTitles(), [], "the server's state never says it");
	});

	it("only a visible page claims a notice; it acks once the toast shows; the toast reads the notice's own fixed text", async () => {
		await unmountAll();
		await act(async () => { toastManager.clear(); });
		const calls: string[] = [];
		const recovered = { ...downloaded, revision: 3, errorContext: "install" as const, message: "Couldn’t check for updates. Try again later.", installFailedNotice: 4, installFailedNoticeMessage: "Couldn’t install the update." };
		bridge(recovered);
		window.lh!.claimUpdateNotice = async (key: string) => { calls.push(`claim ${key}`); return true; };
		window.lh!.ackUpdateNotice = async (key: string) => { calls.push(`ack ${key}`); return true; };
		const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
		try {
			await mount(<><UpdateLaunchNotice /><Toaster /></>);
			await settle();
			assert.deepEqual([calls, toastTitles()], [[], []], "a hidden page doesn't spend it");
			Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
			await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
			await settle();
		} finally {
			if (visibility) Object.defineProperty(document, "visibilityState", visibility); else Reflect.deleteProperty(document, "visibilityState");
		}
		assert.deepEqual(calls, ["claim install-failed:4", "ack install-failed:4"], "claimed when visible, acked once shown");
		assert.deepEqual([toastTitles(), toastLines()], [["Could not install update"], ["Couldn’t install the update."]], "the notice's text, not whatever message the state holds now");
	});

	it("a claim reply that arrives once the page is hidden shows and acks nothing until the page is visible again", async () => {
		await unmountAll();
		await act(async () => { toastManager.clear(); });
		const calls: string[] = [];
		let release!: (first: boolean) => void;
		bridge(state({ status: "available", version: "0.3.8", revision: 1, availableVersion: "0.3.8", notAppliedVersion: "0.3.8" }));
		window.lh!.claimUpdateNotice = (key: string) => { calls.push(`claim ${key}`); return new Promise((resolve) => { release = resolve; }); };
		window.lh!.ackUpdateNotice = async (key: string) => { calls.push(`ack ${key}`); return true; };
		const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
		const setVisibility = async (value: string) => {
			Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
			await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); });
		};
		try {
			await mount(<><UpdateLaunchNotice current="0.3.7" /><Toaster /></>);
			await settle();
			assert.deepEqual(calls, ["claim not-applied:0.3.8"], "claimed while visible");
			await setVisibility("hidden");
			await act(async () => { release(true); });
			await settle();
			assert.deepEqual([calls, toastTitles()], [["claim not-applied:0.3.8"], []], "hidden when the reply came: not shown, not acked");
			await setVisibility("visible");
			await settle();
			assert.deepEqual(toastTitles(), ["Update did not apply"], "shown once visible");
			assert.deepEqual(calls, ["claim not-applied:0.3.8", "ack not-applied:0.3.8"], "and only then acked");
		} finally {
			if (visibility) Object.defineProperty(document, "visibilityState", visibility); else Reflect.deleteProperty(document, "visibilityState");
		}
	});

	it("the sidebar's Install tells main it started it; Settings' Install doesn't (its failure raises no toast)", async () => {
		await unmountAll();
		const sources: unknown[] = [];
		bridge(downloaded);
		window.lh!.installUpdate = async (...args: unknown[]) => { sources.push(args[0]); return true; };
		const host = await mount(<><SidebarUpdatePill /><UpdateSettings {...props} /></>);
		await settle();
		await click(q(host, "update-pill")); await click(q(document, "install-update-confirm")); await settle();
		await click(q(host, "update-button")); await click(q(document, "install-update-confirm")); await settle();
		assert.deepEqual(sources, ["sidebar", undefined]);
	});

	it("Ctrl+Escape on a focused toast is the toast's, with the release notes open: it never reaches the app's shortcuts", async () => {
		await unmountAll();
		await act(async () => { toastManager.clear(); });
		bridge(state({ status: "available", version: "0.3.8", revision: 1, availableVersion: "0.3.8", releaseNotes: [{ version: "0.3.8", items: ["A change"] }] }));
		const host = await mount(<><SidebarUpdatePill /><Toaster /></>);
		await settle();
		await hover(q(host, "update-pill")!);
		await act(async () => { toastManager.add({ title: "Hello" }); });
		await key(q(host, "update-pill")!, "F6");
		const reached: string[] = [];
		const onWindow = (event: Event) => { reached.push((event as KeyboardEvent).key); };
		window.addEventListener("keydown", onWindow);
		try {
			await key(q(document, "toast")!, "Escape", { ctrlKey: true });
		} finally {
			window.removeEventListener("keydown", onWindow);
		}
		assert.deepEqual(reached, [], "not the chat's abort");
		assert.deepEqual(toastTitles(), [], "the toast took it");
	});

	it("a focused toast gets Escape before open release notes", async () => {
		await unmountAll();
		await act(async () => { toastManager.clear(); });
		bridge(state({ status: "available", version: "0.3.8", revision: 1, availableVersion: "0.3.8", releaseNotes: [{ version: "0.3.8", items: ["A change"] }] }));
		const host = await mount(<><SidebarUpdatePill /><Toaster /></>);
		await settle();
		await hover(q(host, "update-pill")!);
		assert.ok(q(document, "update-pill-notes"), "the notes are open");
		await act(async () => { toastManager.add({ title: "Hello" }); });
		await key(q(host, "update-pill")!, "F6");
		assert.ok(document.activeElement === q(document, "toast"));
		await key(q(document, "toast")!, "Escape");
		assert.deepEqual(toastTitles(), [], "Escape dismissed the toast");
		assert.ok(q(document, "update-pill-notes"), "the notes stayed open");
	});

	it("Settings raises T3's Settings toasts: failed checks, downloads and installs, never a downloaded one", async () => {
		const settingsWithToasts = async (initial: UpdateState) => {
			await unmountAll();
			await act(async () => { toastManager.clear(); });
			const b = bridge(initial);
			const host = await mount(<><UpdateSettings {...props} /><Toaster /></>);
			await settle();
			return { b, button: () => q(host, "update-button")! };
		};
		const shown = () => [toastTitles(), toastLines()];
		let r = await settingsWithToasts(offered);
		window.lh!.downloadUpdate = async () => ({ accepted: true, completed: true, state: downloaded });
		await click(r.button()); await settle();
		assert.deepEqual(toastTitles(), [], "notifyDownloaded: false");
		r = await settingsWithToasts(offered);
		window.lh!.downloadUpdate = async () => ({ accepted: true, completed: false, state: { ...offered, errorContext: "download", message: "Couldn’t download the update. Try again." } });
		await click(r.button()); await settle();
		assert.deepEqual(shown(), [["Could not download update"], ["Couldn’t download the update. Try again."]]);
		r = await settingsWithToasts(offered);
		window.lh!.downloadUpdate = async () => { throw new Error("sensitive raw diagnostics"); };
		await click(r.button()); await settle();
		assert.deepEqual(shown(), [["Could not start update download"], ["An unexpected error occurred."]]);
		r = await settingsWithToasts(state({ status: "idle", revision: 1 }));
		window.lh!.checkForUpdates = async () => ({ checked: false, state: state({ status: "idle", revision: 1 }) });
		await click(r.button()); await settle();
		assert.deepEqual(shown(), [["Could not check for updates"], ["Automatic updates are not available in this build."]]);
		r = await settingsWithToasts(state({ status: "idle", revision: 1 }));
		window.lh!.checkForUpdates = async () => { throw new Error("sensitive raw diagnostics"); };
		await click(r.button()); await settle();
		assert.deepEqual(shown(), [["Could not check for updates"], ["Update check failed."]]);
		r = await settingsWithToasts(state({ status: "idle", revision: 1 }));
		window.lh!.checkForUpdates = async () => ({ checked: true, state: state({ status: "up-to-date", revision: 2 }) });
		await click(r.button()); await settle();
		assert.deepEqual(toastTitles(), [], "a check that ran raises none");
		r = await settingsWithToasts(downloaded);
		window.lh!.installUpdate = async () => { throw new Error("sensitive raw diagnostics"); };
		await click(r.button()); await click(q(document, "install-update-confirm")); await settle();
		assert.deepEqual(shown(), [["Could not install update"], ["An unexpected error occurred."]]);
		assert.equal(inert(r.button()), false, "pending ends with the install (T3's .finally)");
		r = await settingsWithToasts(downloaded);
		window.lh!.installUpdate = async () => false;
		await click(r.button()); await click(q(document, "install-update-confirm")); await settle();
		assert.deepEqual(toastTitles(), [], "a refused install raises none from Settings (T3's About has no refused branch)");
		assert.ok(!document.body.textContent!.includes("sensitive"));
	});

	it("Settings on a self-hosted server raises none (the server's updater raises no toasts)", async () => {
		await unmountAll();
		await act(async () => { toastManager.clear(); });
		globalThis.fetch = async (_input: string | URL | Request, init?: RequestInit) => { if (init?.method === "POST") throw new Error("offline"); return Response.json(state({ status: "idle", revision: 1 })); };
		const host = await mount(<><UpdateSettings {...props} /><Toaster /></>);
		await settle();
		await click(q(host, "update-button")); await settle();
		assert.deepEqual(toastTitles(), []);
	});
});

describe("Update everything in the desktop app's window onto a server (roadmap item 23)", () => {
	const V71 = "0.6.1-nightly.20261118.71";
	const V72 = "0.6.1-nightly.20261118.72";
	const V73 = "0.6.1-nightly.20261118.73";
	type Status = { version: string; target: string | null; phase: string; error: string | null; serverOnly?: boolean; downloadPercent?: number | null; releaseNotes?: unknown; omittedReleaseCount?: unknown; revision?: number };
	function remote(status: Status, server: UpdateState, { installApp = true } = {}) {
		let current = status;
		const calls = { getStatus: 0, check: 0, download: 0, install: 0, installApp: 0, fetches: [] as string[] };
		window.lh = { desktopUpdate: {
			getStatus: async () => { calls.getStatus++; return current as never; },
			check: async () => { calls.check++; },
			download: async () => { calls.download++; },
			install: async () => { calls.install++; },
			...(installApp ? { installApp: async () => { calls.installApp++; } } : {}),
		} };
		globalThis.fetch = async (input) => { calls.fetches.push(String(input)); return Response.json(server); };
		return { calls, set: (next: Status) => { current = next; } };
	}
	const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
	const pillIn = async (status: Status, server: UpdateState) => {
		const r = remote(status, server);
		const host = await mount(<SidebarUpdatePill pageVersion={server.runningVersion} />);
		await settle();
		return { ...r, pill: () => q(host, "update-pill")! };
	};

	// Revision PR 7: an app with its own Update everything dialog, and the page's capsule.
	function everythingRemote(status: Status & { run?: unknown; result?: number | null }, server: UpdateState, { opened = { started: true } as unknown, results = [] as unknown[] } = {}) {
		let current = status;
		const calls = { everything: [] as unknown[][], takeResult: 0, ready: 0, later: 0, retry: 0, dismiss: 0, install: 0 };
		window.lh = { desktopUpdate: {
			getStatus: async () => current as never,
			check: async () => {}, download: async () => {}, installApp: async () => {},
			install: async () => { calls.install++; },
			everything: async (...args: unknown[]) => { calls.everything.push(args); return opened; },
			ready: async () => { calls.ready++; }, later: async () => { calls.later++; }, retry: async () => { calls.retry++; return { started: false }; }, dismiss: async () => { calls.dismiss++; },
			takeResult: async () => { calls.takeResult++; return results.shift() ?? null; },
		} } as never;
		globalThis.fetch = async () => Response.json(server);
		return { calls, set: (next: typeof status) => { current = next; } };
	}
	const refreshDesktop = async () => { await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); }); await settle(); };

	it("the everything control asks the app for its own dialog and names nothing; the capsule takes over, and says when it shows", async () => {
		const r = everythingRemote({ version: V71, target: V72, phase: "available", error: null }, state({ status: "up-to-date", runningVersion: V71 }));
		const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
		await settle();
		await click(q(host, "update-pill")); await settle();
		assert.deepEqual(r.calls.everything, [[]], "one call, no arguments: the app plans, asks and starts");
		assert.equal(r.calls.install, 0);
		assert.equal(q(document, "update-everything-dialog") === null, true, "no dialog in the server's page");
		r.set({ version: V71, target: V72, phase: "updating", error: null, run: { phase: "countdown", localVersion: V72, restartAt: null, awaitingPage: true, machines: [{ label: "max-desktop", status: "done", startedAt: Date.now(), failure: null }] } });
		await refreshDesktop();
		assert.equal(q(host, "update-pill") === null, true, "the capsule stands in for the control");
		assert.equal(q(host, "update-capsule") !== null, true);
		assert.ok(r.calls.ready >= 1, "it tells the app it shows the run, so the countdown can start");
	});

	it("ready() only while the capsule can be seen: a closed sidebar is still mounted, at width 0", async () => {
		const r = everythingRemote({ version: V71, target: V72, phase: "available", error: null }, state({ status: "up-to-date", runningVersion: V71 }));
		document.documentElement.setAttribute("data-lh-sidebar", "closed");
		try {
			const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
			await settle();
			r.set({ version: V71, target: V72, phase: "updating", error: null, run: { phase: "countdown", localVersion: V72, restartAt: null, awaitingPage: true, machines: [] } });
			await refreshDesktop();
			assert.equal(q(host, "update-capsule") !== null, true);
			assert.equal(r.calls.ready, 0, "closed: the app's own countdown shows instead");
			await act(async () => { document.documentElement.removeAttribute("data-lh-sidebar"); await new Promise((resolve) => setTimeout(resolve, 0)); });
			await settle();
			assert.equal(r.calls.ready, 1, "opened while the app still waits: now it shows");
		} finally { document.documentElement.removeAttribute("data-lh-sidebar"); }
	});

	it("a click is never silent: a bridge call that fails says so in a toast", async () => {
		toastManager.clear();
		everythingRemote({ version: V71, target: V72, phase: "available", error: null }, state({ status: "up-to-date", runningVersion: V71 }));
		(window.lh!.desktopUpdate as unknown as { everything: () => Promise<unknown> }).everything = async () => { throw new Error("Update everything opens only from a click."); };
		const host = await mount(<><SidebarUpdatePill pageVersion={V71} /><Toaster /></>);
		await settle();
		await click(q(host, "update-pill")); await settle();
		assert.deepEqual([...document.querySelectorAll("[data-testid='toast-title']")].map((node) => node.textContent), ["Couldn’t update everything."]);
	});

	it("a key that closed the app's dialog with Update puts focus on the capsule that stands in for the control", async () => {
		const r = everythingRemote({ version: V71, target: V72, phase: "available", error: null }, state({ status: "up-to-date", runningVersion: V71 }), { opened: { started: true, keyboard: true, dialog: true } });
		const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
		await settle();
		q(host, "update-pill")!.focus();
		r.set({ version: V71, target: V72, phase: "updating", error: null, run: { phase: "servers", localVersion: V72, restartAt: null, awaitingPage: false, machines: [{ label: "max-desktop", status: "waiting", startedAt: Date.now(), failure: null }] } });
		await click(q(host, "update-pill")); await settle(); await settle();
		assert.equal(q(host, "update-pill") === null, true);
		assert.equal(document.activeElement === q(host, "update-capsule-button"), true, "focus is on the capsule, not lost with the control");
	});

	it("a keyboard run: the page main reloads puts focus on the capsule, and What's new waits until the run ends", async () => {
		const server = state({ status: "up-to-date", runningVersion: V72 });
		const counting = { version: V71, target: V72, phase: "updating", error: null, run: { phase: "countdown", localVersion: V72, restartAt: null, awaitingPage: true, keyboard: true, machines: [{ label: "max-desktop", status: "done", startedAt: Date.now(), failure: null }] } };
		const r = everythingRemote({ version: V71, target: V72, phase: "updating", error: null }, server);
		globalThis.fetch = async (input) => String(input) === "/api/whats-new"
			? Response.json({ version: V72, releaseNotes: [], omittedReleaseCount: 0 })
			: Response.json(server);
		// The reloaded page: focus starts in the composer.
		const host = await mount(<><textarea data-testid="composer" /><SidebarUpdatePill pageVersion={V72} /><WhatsNewDialog pageVersion={V72} /></>);
		q(host, "composer")!.focus();
		await settle();
		// Then the app's status for the run.
		r.set(counting);
		await refreshDesktop(); await settle();
		assert.equal(r.calls.ready, 1);
		assert.equal(document.activeElement === q(host, "update-capsule-button"), true, "on the capsule: Later is one Enter away");
		assert.equal(q(document, "whats-new-dialog") === null, true, "no modal over the countdown");
		// Later: the run ends, and What's new shows.
		r.set({ version: V71, target: V72, phase: "downloaded", error: null, run: null });
		await refreshDesktop(); await settle();
		assert.equal(q(document, "whats-new-dialog") !== null, true, "held back, not lost");
	});

	it("Later then Got it returns keyboard focus to the replacement update pill", async () => {
		const server = state({ status: "up-to-date", runningVersion: V72 });
		const counting = { version: V71, target: V72, phase: "updating", error: null, run: { phase: "countdown", localVersion: V72, restartAt: Date.now() + 30_000, awaitingPage: false, keyboard: true, machines: [] } };
		const r = everythingRemote(counting, server);
		const stop = trackInputModality(window);
		holdWhatsNew(true);
		globalThis.fetch = async (input) => String(input) === "/api/whats-new"
			? Response.json({ version: V72, releaseNotes: [], omittedReleaseCount: 0 })
			: Response.json(server);
		(window.lh!.desktopUpdate as unknown as { later: () => Promise<void> }).later = async () => {
			r.set({ version: V71, target: V72, phase: "downloaded", error: null, run: null });
		};
		try {
			const host = await mount(<><SidebarUpdatePill pageVersion={V72} /><WhatsNewDialog pageVersion={V72} /></>);
			await settle(); await settle();
			const capsule = keyboardFocusable(q(host, "update-capsule-button")!);
			capsule.focus();
			await key(capsule, "Enter"); await settle();
			const later = q(document, "update-capsule-details-action")!;
			assert.equal(document.activeElement, later);
			await key(later, " "); await click(later); await settle(); await settle();
			const done = q(document, "whats-new-done")!;
			assert.ok(done, "the deferred dialog appears");
			assert.equal(document.activeElement, done);
			await key(done, "Enter"); await click(done); await settle(); await settle();
			assert.equal(document.activeElement, q(host, "update-pill"));
		} finally { stop(); holdWhatsNew(false); }
	});

	it("What's new restores its actual opener on a keyboard close, but not on a pointer close", async () => {
		for (const modality of ["keyboard", "pointer"] as const) {
			const response = deferred<Response>();
			globalThis.fetch = async (input) => String(input) === "/api/whats-new" ? response.promise : new Response(null, { status: 204 });
			const stop = trackInputModality(window);
			try {
				const host = await mount(<><button data-testid="before-whats-new">Before</button><WhatsNewDialog pageVersion={V72} /></>);
				const before = q(host, "before-whats-new")!;
				before.focus();
				await act(async () => { response.resolve(Response.json({ version: V72, releaseNotes: [], omittedReleaseCount: 0 })); });
				await settle(); await settle();
				const done = q(document, "whats-new-done")!;
				assert.equal(document.activeElement, done);
				if (modality === "keyboard") await key(done, "Enter");
				else window.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
				await click(done); await settle(); await settle();
				assert.equal(document.activeElement === before, modality === "keyboard");
			} finally { stop(); await unmountAllRoots(); }
		}
	});

	it("a run started with a click moves no focus on the reloaded page", async () => {
		const server = state({ status: "up-to-date", runningVersion: V72 });
		const r = everythingRemote({ version: V71, target: V72, phase: "updating", error: null }, server);
		const host = await mount(<><textarea data-testid="composer" /><SidebarUpdatePill pageVersion={V72} /></>);
		q(host, "composer")!.focus();
		await settle();
		r.set({ version: V71, target: V72, phase: "updating", error: null, run: { phase: "countdown", localVersion: V72, restartAt: null, awaitingPage: true, keyboard: false, machines: [] } });
		await refreshDesktop(); await settle();
		assert.equal(r.calls.ready, 1);
		assert.equal(document.activeElement === q(host, "composer"), true);
	});

	it("an ask main refuses (its cooldown) keeps focus on the control, to press Enter again", async () => {
		toastManager.clear();
		everythingRemote({ version: V71, target: V72, phase: "available", error: null }, state({ status: "up-to-date", runningVersion: V71 }), { opened: { error: { title: "Update everything", detail: "Try again in a moment." } } });
		const host = await mount(<><SidebarUpdatePill pageVersion={V71} /><Toaster /></>);
		await settle();
		const pill = q(host, "update-pill")!;
		let blurred = false;
		pill.blur = () => { blurred = true; };
		pill.focus();
		await click(pill); await settle();
		assert.deepEqual([...document.querySelectorAll("[data-testid='toast-description']")].map((node) => node.textContent), ["Try again in a moment."]);
		assert.equal(blurred, false, "not let go of, as after a dialog's click");
		assert.equal(document.activeElement === pill, true);
	});

	it("what the app can't do says why in a toast", async () => {
		toastManager.clear();
		const r = everythingRemote({ version: V71, target: V72, phase: "available", error: null }, state({ status: "up-to-date", runningVersion: V71 }), { opened: { error: { title: "Couldn’t update everything.", detail: "max-desktop runs a newer version." } } });
		const host = await mount(<><SidebarUpdatePill pageVersion={V71} /><Toaster /></>);
		await settle();
		await click(q(host, "update-pill")); await settle();
		assert.equal(r.calls.everything.length, 1);
		assert.deepEqual([...document.querySelectorAll("[data-testid='toast-title']")].map((node) => node.textContent), ["Couldn’t update everything."]);
	});

	it("the result toast counts this app by the app's own version, and each new result shows once", async () => {
		toastManager.clear();
		// The page is the server's, on an older version than the app that just updated.
		const r = everythingRemote({ version: V72, target: null, phase: "up-to-date", error: null, result: 1 }, state({ status: "up-to-date", runningVersion: V71 }), {
			results: [{ localVersion: V72, updatedServers: 1, failures: [] }, { localVersion: null, updatedServers: 0, failures: ["max-desktop: refused"] }],
		});
		await mount(<><SidebarUpdatePill pageVersion={V71} /><Toaster /></>);
		await settle(); await settle();
		const titles = () => [...document.querySelectorAll("[data-testid='toast-title']")].map((node) => node.textContent);
		assert.deepEqual(titles(), ["Updated this app and 1 server"], "by the app's V72, not this page's V71");
		await refreshDesktop();
		assert.equal(r.calls.takeResult, 1, "the same result isn't read twice");
		r.set({ version: V72, target: null, phase: "up-to-date", error: null, result: 2 });
		await refreshDesktop(); await settle();
		assert.equal(r.calls.takeResult, 2, "a new one is");
		assert.deepEqual(titles(), ["Updated this app and 1 server", "Update failed"]);
	});

	it("a newer app with the server behind it shows T3's everything state, and clicking only asks the app", async () => {
		const { calls, pill } = await pillIn({ version: V71, target: V72, phase: "available", error: null }, state({ status: "up-to-date", runningVersion: V71 }));
		assert.equal(pill().getAttribute("data-action"), "everything");
		assert.equal(pill().getAttribute("aria-label"), "Update this app and 1 server");
		assert.ok(pill().querySelector(".lucide-circle-arrow-up"), "T3's CircleArrowUp icon");
		await click(pill());
		await settle();
		assert.equal(calls.install, 1, "the app opens its own confirmation");
		assert.equal(calls.download, 0);
		assert.ok(!calls.fetches.some((url) => url.includes("/install")), "the page never installs anything on the server itself");
	});

	it("everything's hover shows this app's release notes under T3's summary (the hover bug: it showed nothing)", async () => {
		const appNotes = [{ version: V72, items: ["**Cards.** Practice with cards."] }];
		const serverNotes = [{ version: V72, items: ["Server-side copy"] }];
		const { pill } = await pillIn({ version: V71, target: V72, phase: "available", error: null, releaseNotes: appNotes, omittedReleaseCount: 0 },
			state({ status: "up-to-date", runningVersion: V71, releaseNotes: serverNotes }));
		assert.equal(pill().getAttribute("data-action"), "everything");
		await hover(pill());
		const popover = q(document, "update-pill-notes");
		assert.ok(popover, "the notes open");
		// T3's header follows the app's own state: available reads "Update ready to download" (SidebarUpdateReleaseNotes.tsx:82-93).
		assert.equal(q(popover!, "update-notes-header")!.firstElementChild!.firstElementChild!.textContent, "Update ready to download");
		assert.equal(q(popover!, "update-notes-age")!.textContent, V72);
		assert.equal(popover!.querySelector("strong")!.textContent, "Cards.", "this app's notes, not the server's");
		assert.ok(!popover!.textContent!.includes("Server-side copy"));
	});

	it("everything with this app's update downloaded heads the notes with T3's summary", async () => {
		const { pill } = await pillIn({ version: V71, target: V72, phase: "downloaded", error: null, releaseNotes: [{ version: V72, items: ["App change"] }], omittedReleaseCount: 0 },
			state({ status: "up-to-date", runningVersion: V71 }));
		assert.equal(pill().getAttribute("data-action"), "everything");
		await hover(pill());
		assert.equal(q(document, "update-notes-header")?.textContent, "Update this app and 1 server");
	});

	it("this app's download, downloading and install states show its notes; a run, or an app without notes, keeps the tooltip", async () => {
		const appNotes = [{ version: V72, items: ["App change"] }];
		const cases: Array<[string, Status, boolean]> = [
			["app-download", { version: V71, target: V72, phase: "available", error: null, releaseNotes: appNotes }, true],
			["app-install", { version: V71, target: V72, phase: "downloaded", error: null, releaseNotes: appNotes }, true],
			["downloading", { version: V71, target: V72, phase: "downloading", error: null, downloadPercent: 20, releaseNotes: appNotes }, true],
			// T3 shows no notes while an Update everything run is going.
			["restarting", { version: V71, target: V72, phase: "updating", error: null, releaseNotes: appNotes }, false],
			// An app from before the bridge carried notes.
			["app-download", { version: V71, target: V72, phase: "available", error: null }, false],
		];
		for (const [action, status, showsNotes] of cases) {
			const server = state({ status: "up-to-date", runningVersion: V72, committed: true });
			const r = remote(status, server);
			const host = await mount(<SidebarUpdatePill pageVersion={V72} />);
			await settle();
			assert.equal(q(host, "update-pill")!.getAttribute("data-action"), action);
			await hover(q(host, "update-pill")!);
			assert.equal(!!q(document, "update-pill-notes"), showsNotes, `${action}: notes`);
			if (showsNotes) assert.ok(q(document, "update-pill-notes")!.textContent!.includes("App change"));
			void r;
			const { root } = roots.pop()!; await act(async () => { root.unmount(); }); host.remove();
		}
	});

	it("reads the bridge's notes tolerantly: an older app's status or a malformed group is no notes, never a broken status", () => {
		assert.equal(readDesktopAppStatus(null), null);
		assert.equal(readDesktopAppStatus({ version: V71 }), null);
		const base = { version: V71, target: null, phase: "up-to-date", error: null };
		assert.equal(readDesktopAppStatus({ ...base, serverOnly: true })!.serverOnly, true, "an app that plans the server-only flow says so");
		for (const claim of [undefined, false, "true", 1, {}]) assert.equal("serverOnly" in readDesktopAppStatus({ ...base, serverOnly: claim })!, false, `${String(claim)} is not a yes`);
		assert.deepEqual(readDesktopAppStatus({ version: V71, target: V72, phase: "available", error: null }),
			{ version: V71, target: V72, phase: "available", error: null, releaseNotes: [], omittedReleaseCount: 0, run: null, result: null }, "an older app: no run, no result toast");
		const good = { version: V72, items: ["a"], totalItems: 1 };
		const read = readDesktopAppStatus({ version: V71, target: V72, phase: "available", error: null, omittedReleaseCount: "2",
			releaseNotes: [good, { version: 3, items: [] }, { version: V71, items: [1] }, null] });
		assert.deepEqual(read?.releaseNotes, [good]);
		assert.equal(read?.omittedReleaseCount, 0);
		// The bridge's caps again: a version of at most 64 characters, a date of at most 40, a bounded count.
		const capped = readDesktopAppStatus({ version: V71, target: V72, phase: "available", error: null, omittedReleaseCount: 1e9,
			releaseNotes: [{ version: "9".repeat(65), items: ["a"] }, { version: V72, releasedAt: `2026-11-18T00:00:00Z${"0".repeat(30)}`, items: ["b"] }, { version: V71, releasedAt: "2026-11-18", items: ["c"] }] });
		assert.deepEqual(capped?.releaseNotes, [{ version: V72, items: ["b"], totalItems: 1 }, { version: V71, releasedAt: "2026-11-18", items: ["c"], totalItems: 1 }]);
		// T3's summary fields come through, bounded like the bridge's.
		const summary = readDesktopAppStatus({ version: V71, target: V72, phase: "available", error: null,
			releaseNotes: [{ version: V72, items: ["b"], totalItems: 9, stats: "9 changes from 1 contributor", footer: "Plus 1 more bug fix.", intro: "x".repeat(601), extra: "dropped" }] });
		assert.deepEqual(summary?.releaseNotes, [{ version: V72, items: ["b"], totalItems: 9, stats: "9 changes from 1 contributor", footer: "Plus 1 more bug fix." }]);
		// Trimmed and collapsed before the bound: padding doesn't push a field over it.
		const padded = readDesktopAppStatus({ version: V71, target: V72, phase: "available", error: null,
			releaseNotes: [{ version: V72, items: ["b"], stats: `   ${"x".repeat(60)}     ${"y".repeat(58)}   ` }] });
		assert.equal(padded?.releaseNotes?.[0]?.stats, `${"x".repeat(60)} ${"y".repeat(58)}`);
		assert.equal(capped?.omittedReleaseCount, 1000);
	});

	it("shownReleaseNotes picks whose notes: this app's for its own states, the server's otherwise", () => {
		const app = { version: V71, target: V72, phase: "available" as const, error: null, releaseNotes: [{ version: V72, items: ["app"] }], omittedReleaseCount: 1 };
		const server = state({ status: "downloaded", version: V72, releaseNotes: [{ version: V72, items: ["server"] }], omittedReleaseCount: 2 });
		assert.deepEqual(shownReleaseNotes(server, "everything", app), { releaseNotes: app.releaseNotes, omittedReleaseCount: 1, offeredVersion: V72, available: true });
		assert.deepEqual(shownReleaseNotes(server, "install", app), { releaseNotes: server.releaseNotes, omittedReleaseCount: 2, offeredVersion: V72, available: false });
		assert.deepEqual(shownReleaseNotes(server, "downloading", { ...app, phase: "downloading" }), { releaseNotes: app.releaseNotes, omittedReleaseCount: 1, offeredVersion: V72, available: false });
		assert.deepEqual(shownReleaseNotes(server, "downloading", null), { releaseNotes: server.releaseNotes, omittedReleaseCount: 2, offeredVersion: V72, available: false });
		assert.equal(shownReleaseNotes({ ...server, status: "available" }, "download", null)?.available, true, "the server's own available update");
		assert.equal(shownReleaseNotes(server, "check", app), null);
		assert.equal(shownReleaseNotes(server, "reload", app), null);
		assert.equal(shownReleaseNotes(server, "everything", { ...app, phase: "updating" }), null);
		assert.equal(shownReleaseNotes(server, "everything", { ...app, releaseNotes: [] }), null);
	});

	it("this app's own download shows its percent in the ring and label, not the server's", async () => {
		const r = await pillIn({ version: V71, target: V72, phase: "downloading", error: null, downloadPercent: 61.4 }, state({ status: "downloading", version: V72, runningVersion: V71, downloadPercent: 10 }));
		assert.equal(r.pill().getAttribute("data-action"), "downloading");
		assert.equal(r.pill().getAttribute("aria-label"), "Downloading update (61%)");
		for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); }
		const old = await pillIn({ version: V71, target: V72, phase: "downloading", error: null }, state({ status: "up-to-date", runningVersion: V71 }));
		assert.equal(old.pill().getAttribute("aria-label"), "Downloading update", "an app that doesn't report a percent");
	});

	it("with the server already on the app's version it is a plain app download or install (T3 shows everything only while a server is behind)", async () => {
		const down = await pillIn({ version: V71, target: V72, phase: "available", error: null }, state({ status: "up-to-date", runningVersion: V72 }));
		assert.equal(down.pill().getAttribute("data-action"), "app-download");
		assert.equal(down.pill().getAttribute("aria-label"), `Update ${V72} ready to download`);
		await click(down.pill()); await settle();
		assert.equal(down.calls.download, 1);
		for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); }
		const ready = await pillIn({ version: V71, target: V72, phase: "downloaded", error: null }, state({ status: "up-to-date", runningVersion: V72 }));
		assert.equal(ready.pill().getAttribute("data-action"), "app-install");
		assert.equal(ready.pill().getAttribute("aria-label"), `Update ${V72} downloaded. Click to restart and install.`);
		await click(ready.pill()); await settle();
		assert.equal(ready.calls.install, 1, "through the app's confirmation, never the in-page dialog");
		assert.equal(q(document, "install-update-title"), null);
	});

	// This app has nothing newer, but its server runs an older version.
	describe("only the server is behind this app", () => {
		const app = (over: Partial<Status & { run?: unknown; result?: number | null }> = {}): Status & { run?: unknown; result?: number | null } => ({ version: V72, target: null, phase: "up-to-date", error: null, serverOnly: true, ...over });

		it("the control is everything, 'Update 1 server', and a click asks the app's own dialog with no argument", async () => {
			const r = everythingRemote(app(), state({ status: "up-to-date", runningVersion: V71 }));
			const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
			await settle();
			const pill = q(host, "update-pill")!;
			assert.equal(pill.getAttribute("data-action"), "everything");
			assert.equal(pill.getAttribute("aria-label"), "Update 1 server", "T3's sentence for servers alone");
			assert.ok(pill.querySelector(".lucide-circle-arrow-up"), "T3's CircleArrowUp icon");
			assert.equal(pill.tagName, "BUTTON", "a real button: Tab reaches it and Enter or Space presses it");
			assert.equal(pill.hasAttribute("aria-disabled"), false);
			await click(pill); await settle();
			assert.deepEqual(r.calls.everything, [[]], "the app plans, asks and starts: the page names nothing");
			assert.equal(r.calls.install, 0);
		});

		it("main's push moves the label at once: a check that finds the app's own update, then its download, never wait for a poll", async () => {
			const r = everythingRemote(app(), state({ status: "up-to-date", runningVersion: V71 }));
			const subscribers = new Set<(status: unknown) => void>();
			let reads = 0;
			const desktop = window.lh!.desktopUpdate as unknown as { getStatus: () => Promise<unknown>; onStatus: (callback: (status: unknown) => void) => () => void };
			const read = desktop.getStatus;
			desktop.getStatus = async () => { reads++; return read(); };
			desktop.onStatus = (callback) => { subscribers.add(callback); return () => { subscribers.delete(callback); }; };
			const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
			await settle();
			assert.equal(subscribers.size, 1, "subscribed to main's pushes");
			const readsAfterMount = reads;
			const pill = () => q(host, "update-pill")!;
			assert.equal(pill().getAttribute("aria-label"), "Update 1 server");
			// The menu's Check for Updates… finds this app's own update: main pushes, the page doesn't ask.
			await act(async () => { for (const push of subscribers) push(app({ target: V73, phase: "available" })); });
			assert.equal(pill().getAttribute("aria-label"), "Update this app and 1 server", "the label is what main would plan, before anything polls");
			assert.equal(reads, readsAfterMount, "no read was needed");
			await act(async () => { for (const push of subscribers) push(app({ target: V73, phase: "downloading", downloadPercent: 40 })); });
			assert.equal(pill().getAttribute("data-action"), "downloading");
			await act(async () => { for (const push of subscribers) push({ not: "a status" }); });
			assert.equal(pill().getAttribute("data-action"), "downloading", "a malformed push is dropped, the last status stays");
			void r;
			for (const { root, host: node } of roots.splice(0)) { await act(async () => { root.unmount(); }); node.remove(); }
			assert.equal(subscribers.size, 0, "unsubscribed when the page unmounts");
		});

		// The hook itself, with every read held until the test answers it (an IPC reply that is slow to land).
		function heldReads(first: Status) {
			const r = everythingRemote(first, state({ status: "up-to-date", runningVersion: V71 }));
			const subscribers = new Set<(status: unknown) => void>();
			const reads: Array<(status: unknown) => void> = [];
			const desktop = window.lh!.desktopUpdate as unknown as { getStatus: () => Promise<unknown>; onStatus: (callback: (status: unknown) => void) => () => void };
			desktop.getStatus = () => new Promise((resolve) => { reads.push(resolve); });
			desktop.onStatus = (callback) => { subscribers.add(callback); return () => { subscribers.delete(callback); }; };
			const push = (status: unknown) => act(async () => { for (const subscriber of subscribers) subscriber(status); });
			const answer = (status: unknown) => act(async () => { reads.shift()!(status); });
			return { r, subscribers, reads, push, answer };
		}
		let hook: ReturnType<typeof useDesktopAppUpdate> = null;
		function Probe() {
			hook = useDesktopAppUpdate();
			return <div data-testid="probe" data-phase={hook?.status?.phase} data-revision={hook?.status?.revision}>
				<button data-testid="probe-check" onClick={() => void hook?.check()} />
			</div>;
		}
		const seen = (host: HTMLElement) => `${q(host, "probe")!.getAttribute("data-phase")} ${q(host, "probe")!.getAttribute("data-revision")}`;

		it("a mount's or a poll's read that main answered before a push, and that lands after it, never replaces it", async () => {
			const v = heldReads(app({ revision: 5 }));
			const host = await mount(<Probe />);
			await settle();
			assert.equal(v.reads.length, 1, "the mount's read is out");
			await v.push(app({ version: V72, target: V73, phase: "available", revision: 6 }));
			assert.equal(seen(host), "available 6");
			await v.answer(app({ revision: 5 }));
			await settle();
			assert.equal(seen(host), "available 6", "the mount's older read is dropped");
			// A visibility refresh is the same read: out first, overtaken, then answered.
			await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
			assert.equal(v.reads.length, 1, "the refresh's read is out");
			await v.push(app({ version: V72, target: V73, phase: "downloading", downloadPercent: 40, revision: 7 }));
			assert.equal(seen(host), "downloading 7");
			await v.answer(app({ version: V72, target: V73, phase: "available", revision: 6 }));
			await settle();
			assert.equal(seen(host), "downloading 7", "a revision 6 read never undoes revision 7");
		});

		it("the hook's own check(): its refresh afterwards can't undo what a push showed meanwhile", async () => {
			const v = heldReads(app({ revision: 5 }));
			const host = await mount(<Probe />);
			await settle();
			await v.answer(app({ revision: 5 }));
			assert.equal(seen(host), "up-to-date 5");
			await act(async () => { q(host, "probe-check")!.click(); });
			await settle();
			assert.equal(v.reads.length, 1, "check() resolved and its finally-refresh read is out, answered with the older status");
			await v.push(app({ version: V72, target: V73, phase: "checking", revision: 6 }));
			await v.push(app({ version: V72, target: V73, phase: "available", revision: 7 }));
			assert.equal(seen(host), "available 7");
			await v.answer(app({ phase: "up-to-date", revision: 5 }));
			await settle();
			assert.equal(seen(host), "available 7", "the refresh that check() started never replaces the push");
		});

		it("an equal revision applies (a run's steps and a progress read change without one), and the pill shows it", async () => {
			const v = heldReads(app({ version: V72, target: V73, phase: "downloading", downloadPercent: 40, revision: 8 }));
			const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
			await settle();
			await v.answer(app({ version: V72, target: V73, phase: "downloading", downloadPercent: 40, revision: 8 }));
			const ring = () => q(host, "update-download-ring")!;
			assert.equal(ring().getAttribute("data-percent"), "40");
			await v.push(app({ version: V72, target: V73, phase: "downloading", downloadPercent: 60, revision: 8 }));
			assert.equal(ring().getAttribute("data-percent"), "60", "the same revision with newer progress applies: a `<=` guard would keep 40");
			await v.push(app({ version: V72, target: V73, phase: "downloading", downloadPercent: 80 }));
			assert.equal(ring().getAttribute("data-percent"), "80", "no revision at all: taken as it is");
		});

		it("with only the server behind there are no release notes: the hover is the plain tooltip, even if the app kept old ones", async () => {
			everythingRemote(app({ releaseNotes: [{ version: V71, items: ["Old app change"] }], omittedReleaseCount: 0 }), state({ status: "up-to-date", runningVersion: V71, releaseNotes: [{ version: V72, items: ["Server notes"] }] }));
			const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
			await settle();
			const pill = q(host, "update-pill")!;
			assert.equal(pill.getAttribute("data-action"), "everything");
			assert.equal(pill.getAttribute("aria-label"), "Update 1 server");
			await hover(pill);
			assert.equal(q(document, "update-pill-notes"), null);
		});

		it("a target left by a failed check is no offer: the control stays 'Update 1 server', with no stale notes", async () => {
			everythingRemote(app({ target: V73, phase: "error", error: "Couldn’t check for updates. Try again later.", releaseNotes: [{ version: V73, items: ["Stale app change"] }], omittedReleaseCount: 0 }), state({ status: "up-to-date", runningVersion: V71 }));
			const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
			await settle();
			const pill = q(host, "update-pill")!;
			assert.equal(pill.getAttribute("data-action"), "everything");
			assert.equal(pill.getAttribute("aria-label"), "Update 1 server");
			await hover(pill);
			assert.equal(q(document, "update-pill-notes"), null, "no notes of an update that isn't on offer");
		});

		it("an app from before the flow, a dev build, and a plain version against a nightly server never get the control", async () => {
			// The app's Update everything would answer "up to date": the pill leaves the server's own actions alone.
			const older = app(); delete (older as { serverOnly?: boolean }).serverOnly;
			everythingRemote(older, state({ status: "available", version: V73, runningVersion: V71 }));
			const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
			await settle();
			assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "download", "the server's own Download stays");
			// The dev status a `electron .` or unpackaged build reports: version "0.7.0", updater disabled.
			const dev = { version: "0.7.0", phase: "disabled", target: null, error: null, serverOnly: true };
			const nightly = state({ status: "up-to-date", runningVersion: "0.7.0-nightly.20261118.71" });
			assert.equal(resolveUpdateControl(nightly, { pageVersion: nightly.runningVersion ?? "", desktop: dev as DesktopAppStatus }), "check", "a disabled updater offers no flow");
			assert.equal(resolveUpdateControl(nightly, { pageVersion: nightly.runningVersion ?? "", desktop: { ...dev, phase: "up-to-date" } as DesktopAppStatus }), "check", "even with the updater on, a plain 0.7.0 is no update for a nightly (T3 compares within a channel only)");
			// The disabled guard alone: a nightly app on the server's own track, its updater off.
			assert.equal(resolveUpdateControl(state({ status: "up-to-date", runningVersion: V71 }), { pageVersion: V71, desktop: { ...dev, version: V72 } as DesktopAppStatus }), "check", "a disabled updater alone");
		});

		it("an app that offers an update keeps T3's 'Update this app and 1 server' and its notes", async () => {
			everythingRemote({ version: V71, target: V72, phase: "available", error: null, releaseNotes: [{ version: V72, items: ["App change"] }] }, state({ status: "up-to-date", runningVersion: V71 }));
			const host = await mount(<SidebarUpdatePill pageVersion={V71} />);
			await settle();
			assert.equal(q(host, "update-pill")!.getAttribute("aria-label"), "Update this app and 1 server");
			await hover(q(host, "update-pill")!);
			assert.ok(q(document, "update-pill-notes"));
		});

		it("the capsule stands in while the run goes, with no app row, and the result reads 'Updated 1 server'", async () => {
			toastManager.clear();
			const r = everythingRemote(app({ phase: "updating", run: { phase: "servers", localVersion: null, restartAt: null, awaitingPage: false, keyboard: false, machines: [{ label: "max-desktop", status: "downloading", startedAt: Date.now(), failure: null }] } }), state({ status: "up-to-date", runningVersion: V71 }), { results: [{ localVersion: null, updatedServers: 1, failures: [] }] });
			const host = await mount(<><SidebarUpdatePill pageVersion={V71} /><Toaster /></>);
			await settle();
			assert.equal(q(host, "update-pill"), null, "the capsule stands in for the control");
			assert.equal(q(host, "update-capsule-label")!.textContent, "0 of 1 updated", "the server alone: no Downloading step for this app");
			await click(q(host, "update-capsule-button")); await settle();
			const details = q(document, "update-capsule-details");
			assert.ok(details, "the details open");
			assert.match(details!.textContent ?? "", /max-desktop/);
			assert.doesNotMatch(details!.textContent ?? "", /This app/, "no app row: this app isn't part of the run");
			r.set(app({ run: null, result: 1 }));
			await refreshDesktop(); await settle();
			assert.deepEqual([...document.querySelectorAll("[data-testid='toast-title']")].map((node) => node.textContent), ["Updated 1 server"]);
		});

		it("sameReleaseTrack: nightlies with nightlies, plain releases with plain ones, exact versions only", () => {
			assert.equal(sameReleaseTrack(V72, V71), true);
			assert.equal(sameReleaseTrack("0.7.0", "0.6.9"), true);
			assert.equal(sameReleaseTrack("0.7.0", "0.7.0-nightly.20261118.71"), false);
			assert.equal(sameReleaseTrack(V72, "0.6.9"), false);
			assert.equal(sameReleaseTrack("0.7.0-preview.20261119.5", V72), false, "preview and nightly are separate");
			assert.equal(sameReleaseTrack("0.7.0-preview.20261119.5", "0.6.9-preview.20261001.1"), true);
			assert.equal(sameReleaseTrack(V72, "dev"), false);
			assert.equal(sameReleaseTrack(null, V72), false);
		});

		it("resolveUpdateControl: the server's own states and every other case keep their place", () => {
			const behind = state({ status: "up-to-date", runningVersion: V71 });
			const desktop: DesktopAppStatus = { version: V72, target: null, phase: "up-to-date", error: null, serverOnly: true };
			const kind = (server: UpdateState, status: typeof desktop | null = desktop, options: { installing?: boolean } = {}) => resolveUpdateControl(server, { pageVersion: server.runningVersion ?? V71, desktop: status, ...options });
			assert.equal(kind(behind), "everything");
			assert.equal(kind({ ...behind, status: "available", version: V72 }), "everything", "the run also covers a server that only offers its own update");
			assert.equal(kind({ ...behind, status: "downloaded", version: V72, downloadedVersion: V72 }), "everything");
			assert.equal(kind({ ...behind, status: "downloading" }), "downloading", "the server's own staging keeps its progress ring (T3 hides everything while downloading)");
			const downloaded = { ...behind, status: "downloaded" as const, version: V72, downloadedVersion: V72 };
			assert.equal(kind(downloaded, desktop, { installing: true }), "restarting", "after a confirmed Install the restart state wins over everything");
			assert.equal(kind({ ...behind, status: "disabled" }), "unavailable", "a server that can't update itself is no machine to update");
			assert.equal(kind({ ...behind, notice: { kind: "rolled-back", version: V72, text: "x", at: 1 } }), "dismiss-notice", "the rollback notice is read first");
			// Not behind: the server runs this app's version, a newer one, or no exact version.
			assert.equal(kind(state({ status: "up-to-date", runningVersion: V72 }), desktop), "check");
			assert.equal(kind(state({ status: "up-to-date", runningVersion: V73 }), desktop), "check");
			assert.equal(kind(state({ status: "up-to-date", runningVersion: "dev" }), desktop), "check");
			assert.equal(kind(behind, { ...desktop, version: "0.0.0-dev" }), "check", "an app with no exact version asks the server for nothing");
			assert.equal(kind(behind, { ...desktop, phase: "disabled" }), "check", "an app whose updater is off has no release to move a server to");
			assert.equal(resolveUpdateControl(behind, { pageVersion: V71, desktop, everythingBridge: false }), "check", "an app without the everything() bridge can't be asked");
			assert.equal(kind(behind, { ...desktop, serverOnly: undefined }), "check", "an app that doesn't plan the flow");
			assert.equal(kind(state({ status: "up-to-date", runningVersion: "0.7.0-nightly.20261118.71" }), { ...desktop, version: "0.7.0" }), "check", "a plain version is not newer than a nightly of the same core");
			assert.equal(kind(state({ status: "up-to-date", runningVersion: "0.6.9" }), { ...desktop, version: "0.7.0-nightly.20261118.71" }), "check", "nothing is compared across channels");
			// Preview and nightly are separate tracks, in both directions.
			assert.equal(kind(state({ status: "up-to-date", runningVersion: "0.6.9-preview.20261001.1" }), { ...desktop, version: "0.7.0-nightly.20261118.71" }), "check", "a preview server is not moved to a nightly");
			assert.equal(kind(state({ status: "up-to-date", runningVersion: "0.6.9-nightly.20261001.1" }), { ...desktop, version: "0.7.0-preview.20261119.5" }), "check", "a nightly server is not moved to a preview");
			assert.equal(kind(state({ status: "up-to-date", runningVersion: "0.7.0-preview.20261101.2" }), { ...desktop, version: "0.7.0-preview.20261119.5" }), "everything", "within a track it is");
			assert.equal(kind(behind, { ...desktop, target: V73, phase: "error" }), "everything", "a target left by a failed check is no offer");
			assert.equal(updateControlTooltip(behind, "everything", V71, { ...desktop, target: V73, phase: "error" }), "Update 1 server");
			// Only the window onto a self-hosted server has this app's status.
			assert.equal(kind(behind, null), "check");
			// An offer that isn't newer than this app is no update either.
			assert.equal(kind(behind, { ...desktop, target: V71, phase: "available" }), "everything");
			assert.equal(kind(behind, { ...desktop, target: V73, phase: "available" }), "everything", "an offer on the table: this app's own flow, with its notes");
			assert.equal(updateControlTooltip(behind, "everything", V71, { ...desktop, target: V71, phase: "available" }), "Update 1 server");
			assert.equal(updateControlTooltip(behind, "everything", V71, { ...desktop, version: V71, target: V72, phase: "available" }), "Update this app and 1 server");
			assert.equal(updateControlTooltip(behind, "everything"), "Update this app and 1 server", "an older caller without the app's status");
		});
	});

	it("while it runs the button stays everything and disabled; the check button checks the server and the app", async () => {
		const r = await pillIn({ version: V71, target: V72, phase: "updating", error: null }, state({ status: "up-to-date", runningVersion: V71 }));
		assert.equal(r.pill().getAttribute("data-action"), "everything");
		assert.equal(r.pill().getAttribute("aria-disabled"), "true");
		await click(r.pill()); await settle();
		assert.equal(r.calls.install, 0);
		r.set({ version: V71, target: null, phase: "up-to-date", error: null });
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		await settle();
		assert.equal(r.pill().getAttribute("data-action"), "check");
		await click(r.pill()); await settle();
		assert.equal(r.calls.check, 1, "the app checks too");
		assert.ok(r.calls.fetches.includes("/api/updates/check"), "and the server");
	});

	it("an uncommitted trial or an inexact server version keeps the run's everything state", async () => {
		const trial = await pillIn({ version: V71, target: V72, phase: "updating", error: null }, state({ status: "up-to-date", runningVersion: V72, committed: false }));
		assert.equal(trial.pill().getAttribute("data-action"), "everything", "the run still waits for the launcher to keep it");
		for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); }
		const dev = await pillIn({ version: V71, target: V72, phase: "updating", error: null }, state({ status: "up-to-date", runningVersion: "dev", committed: true }));
		assert.equal(dev.pill().getAttribute("data-action"), "everything");
	});

	it("once the server runs the app's version and its launcher kept it, the run's restart greys out, spins and reads Restarting to install X…", async () => {
		const r = await pillIn({ version: V71, target: V72, phase: "updating", error: null }, state({ status: "up-to-date", runningVersion: V72, committed: true }));
		assert.equal(r.pill().getAttribute("data-action"), "restarting");
		assert.equal(r.pill().getAttribute("aria-label"), `Restarting to install ${V72}…`);
		assert.equal(r.pill().getAttribute("aria-disabled"), "true");
		assert.match(r.pill().className, /opacity-60/);
		assert.equal(q(document, "update-control-restart-icon")!.getAttribute("data-spinning"), "true");
		await click(r.pill()); await settle();
		assert.equal(r.calls.install, 0);
		// Later, or a failed install: the app offers its downloaded update again.
		r.set({ version: V71, target: V72, phase: "downloaded", error: null });
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		await settle();
		assert.equal(r.pill().getAttribute("data-action"), "app-install");
		assert.equal(r.pill().getAttribute("aria-disabled"), null);
	});

	it("mid-run, a page whose server came back on the new version still reloads by itself, once (#264), under the app's cover", async () => {
		remote({ version: V71, target: V72, phase: "updating", error: null }, state({ status: "up-to-date", runningVersion: V72 }));
		let reloads = 0;
		const host = await mount(<SidebarUpdatePill pageVersion={V71} reload={() => { reloads++; }} />);
		await settle();
		assert.equal(reloads, 1, "the run doesn't hold the page back");
		assert.equal(q(host, "update-pill")!.getAttribute("data-action"), "reload", "reload outranks the run's everything state");
	});

	it("Later's claim in the page is the same once-per-version memory, so the page doesn't reload itself on top", async () => {
		const shell = createRequire(import.meta.url)("../electron/server-list.cjs");
		assert.equal(shell.AUTO_RELOAD_KEY, AUTO_RELOAD_KEY);
		assert.equal(shell.AUTO_RELOAD_MEMORY, AUTO_RELOAD_MEMORY);
		// Run the script main injects before Later's reload, then ask the page's own rule.
		new Function("sessionStorage", shell.claimReloadScript(V72))(window.sessionStorage);
		assert.equal(claimAutoReload(V72), false, "already reloaded for V72: no second reload");
		assert.equal(claimAutoReload("0.6.1-nightly.20261118.73"), true, "a later version still reloads by itself");
	});

	it("Settings shows Server and This app rows; the app row is T3's About button", async () => {
		const r = remote({ version: V71, target: V72, phase: "downloaded", error: null }, state({ status: "up-to-date", runningVersion: V71 }));
		const host = await mount(<UpdateSettings {...props} version={V71} />);
		await settle();
		assert.equal(q(host, "row-version")!.textContent?.includes(`Server ${V71}`), true);
		assert.equal(q(host, "row-desktop-app")!.textContent?.includes(`This app ${V71}`), true);
		assert.equal(q(host, "desktop-app-status")!.textContent, "Update available.");
		const button = q(host, "desktop-app-update")!;
		assert.equal(button.textContent, "Install");
		assert.equal(desktopAppButton({ version: V71, target: V72, phase: "downloaded", error: null }).tooltip, `Update ${V72} downloaded. Click to restart and install.`, "the sidebar's tooltip");
		await click(button); await settle();
		assert.deepEqual([r.calls.installApp, r.calls.install], [1, 0], "Install installs only this app (the app asks with T3's confirm), not Update everything");
		assert.equal(q(document, "install-update-title"), null, "the app asks, not the page");
		r.set({ version: V71, target: V72, phase: "available", error: null });
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		await settle();
		assert.equal(q(host, "desktop-app-update"), button, "the same element");
		assert.equal(button.textContent, "Download");
		await click(button); assert.equal(r.calls.download, 1);
		r.set({ version: V71, target: V72, phase: "downloading", error: null, downloadPercent: 40 });
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		await settle();
		assert.deepEqual([button.textContent, inert(button)], ["Downloading…", true]);
		assert.equal(desktopAppButton({ version: V71, target: V72, phase: "downloading", error: null, downloadPercent: 40 }).tooltip, "Downloading update (40%)");
		r.set({ version: V71, target: null, phase: "checking", error: null });
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		await settle();
		assert.deepEqual([button.textContent, inert(button)], ["Checking…", true]);
		r.set({ version: V71, target: null, phase: "error", error: "Couldn’t check for updates. Try again later." });
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		await settle();
		assert.deepEqual([button.textContent, q(host, "desktop-app-status")!.textContent], ["Check for Updates", "Current version of the application."], "T3's description has no error line");
		assert.equal(desktopAppButton({ version: V71, target: null, phase: "error", error: "Couldn’t check for updates. Try again later." }).tooltip, "Couldn’t check for updates. Try again later.", "the error is the tooltip");
		await click(button); assert.equal(r.calls.check, 1);
		r.set({ version: V71, target: null, phase: "up-to-date", error: null });
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		await settle();
		assert.equal(q(host, "desktop-app-update")!.textContent, "Up to Date");
		assert.equal(q(host, "desktop-app-status")!.textContent, "Current version of the application.");
		r.set({ version: V71, target: null, phase: "disabled", error: null });
		await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
		await settle();
		assert.equal(q(host, "desktop-app-status")!.textContent, "Automatic updates are not available in this build.");
		assert.equal(inert(q(host, "desktop-app-update")), true);
	});

	it("an app from before installApp: This app's Install falls back to its own confirmation", async () => {
		const r = remote({ version: V71, target: V72, phase: "downloaded", error: null }, state({ status: "up-to-date", runningVersion: V71 }), { installApp: false });
		const host = await mount(<UpdateSettings {...props} version={V71} />);
		await settle();
		await click(q(host, "desktop-app-update")); await settle();
		assert.equal(r.calls.install, 1);
	});

	it("browsers and the local desktop window keep one Version row and no app row", async () => {
		bridge(state({ status: "up-to-date", revision: 1 }));
		const host = await mount(<UpdateSettings {...props} />);
		assert.equal(q(host, "row-desktop-app"), null);
		assert.match(q(host, "row-version")!.textContent ?? "", /^Version 0\.3\.7/);
	});
});

describe("install confirm and What's new", () => {
	it("the confirm dialog is T3's text and nothing more: no list of the running work (owner, 2026-11-20)", async () => {
		const fetched: string[] = [];
		globalThis.fetch = async (input) => { fetched.push(String(input)); return Response.json({ items: [{ kind: "turn", title: "Calculus" }] }); };
		await mount(<InstallUpdateDialog open version="0.3.8" onClose={() => {}} onConfirm={() => {}} />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(q(document, "install-update-title")!.textContent, "Install update 0.3.8 and restart LearnHarness?");
		assert.equal(q(document, "install-update-line")!.textContent, "Any running tasks will be interrupted. Make sure you're ready before continuing.");
		assert.ok(!q(document, "install-update-running"), "no Running now list");
		assert.ok(!document.body.textContent!.includes("Calculus"));
		assert.deepEqual(fetched, [], "and nothing fetched for it");
	});

	it("What's new shows the groups, or Updated to X with View release on GitHub when there are none", () => {
		const html = renderToStaticMarkup(<WhatsNewBody homepage="https://github.com/o/r" onDone={() => {}}
			whatsNew={{ version: "0.3.9", releaseNotes: [{ version: "0.3.9", items: ["x"] }, { version: "0.3.8", items: ["y"] }], omittedReleaseCount: 0 }} />);
		assert.ok(html.includes("What&#x27;s new in 0.3.9") || html.includes("What's new in 0.3.9"));
		assert.ok(html.includes("Changes in 0.3.8"));
		const empty = renderToStaticMarkup(<WhatsNewBody homepage="https://github.com/o/r" onDone={() => {}} whatsNew={{ version: "0.3.9", releaseNotes: [], omittedReleaseCount: 0 }} />);
		assert.ok(empty.includes("Updated to version 0.3.9."));
		assert.ok(empty.includes('href="https://github.com/o/r/releases/tag/v0.3.9"'));
		assert.ok(empty.includes("View release on GitHub"));
	});

	it("Got it marks the running version seen on the server and closes the popup", async () => {
		const posts: unknown[] = [];
		globalThis.fetch = async (input, init) => {
			if (String(input) === "/api/whats-new/seen") { posts.push(JSON.parse(String(init?.body))); return new Response(null, { status: 204 }); }
			assert.equal(String(input), "/api/whats-new");
			return Response.json({ version: "0.3.9", releaseNotes: [], omittedReleaseCount: 0 });
		};
		await mount(<WhatsNewDialog />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.ok(q(document, "whats-new-dialog"));
		await click(q(document, "whats-new-done"));
		assert.equal(q(document, "whats-new-dialog"), null);
		assert.deepEqual(posts, [{ version: "0.3.9" }]);
	});
});

describe("What's new waits for the reload", () => {
	it("is held back while the server runs a newer version than the page, without marking it seen, and shows once on the page that runs it", async () => {
		const posts: unknown[] = [];
		let seen = false;
		globalThis.fetch = async (input, init) => {
			if (String(input) === "/api/whats-new/seen") { seen = true; posts.push(JSON.parse(String(init?.body))); return new Response(null, { status: 204 }); }
			assert.equal(String(input), "/api/whats-new");
			return Response.json(seen ? null : { version: "0.6.1-nightly.20261118.65", releaseNotes: [], omittedReleaseCount: 0 });
		};
		const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		// The old tab: page code .64, server .65. Nothing shows, nothing is recorded.
		await mount(<WhatsNewDialog pageVersion="0.6.1-nightly.20261118.64" />);
		await settle();
		assert.equal(q(document, "whats-new-dialog"), null, "held back: the reload button stays visible");
		assert.deepEqual(posts, [], "not marked seen while held back");
		for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); }
		// After the reload (or the next time the app opens): page code .65. Shows once.
		await mount(<WhatsNewDialog pageVersion="0.6.1-nightly.20261118.65" />);
		await settle();
		assert.equal(q(document, "whats-new-title")!.textContent, "What's new in 0.6.1-nightly.20261118.65");
		await click(q(document, "whats-new-done"));
		assert.deepEqual(posts, [{ version: "0.6.1-nightly.20261118.65" }]);
		for (const { root, host } of roots.splice(0)) { await act(async () => { root.unmount(); }); host.remove(); }
		// Another load later: already seen on the server, so never again.
		await mount(<WhatsNewDialog pageVersion="0.6.1-nightly.20261118.65" />);
		await settle();
		assert.equal(q(document, "whats-new-dialog"), null, "exactly once");
	});

	it("a page as new as the server, or a build without an exact version, shows it as before", async () => {
		globalThis.fetch = async () => Response.json({ version: "0.6.1-nightly.20261118.65", releaseNotes: [], omittedReleaseCount: 0 });
		await mount(<WhatsNewDialog pageVersion="" />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.ok(q(document, "whats-new-dialog"), "no exact page version: never held back");
	});
});

describe("Settings integration", () => {
	it("a stored autoUpdate: false changes nothing: no toggle, the button checks, and nothing is written", async () => {
		const b = bridge();
		const record = { version: 1, general: { autoUpdate: false } };
		const requests: string[] = [];
		globalThis.fetch = async (input, init) => {
			requests.push(`${init?.method ?? "GET"} ${String(input)}`);
			return Response.json({ settings: record });
		};
		const host = await mount(<SettingsDialogBody initialSection="general" onClose={() => {}} />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.ok(q(host, "row-version"));
		assert.equal(q(host, "toggle-auto-update"), null);
		assert.ok(!host.textContent!.includes("automatically"));
		await click(q(host, "update-button")); assert.equal(b.calls.check, 1);
		assert.deepEqual(requests.filter((request) => !request.startsWith("GET")), [], "the old value is left as it is (not migrated)");
	});

	it("Tab in Settings reaches the busy update button and opens its progress tooltip (the app's own Tab, native Tab being prevented)", async () => {
		const b = bridge(state({ status: "downloading", version: "0.3.8", downloadPercent: 40, revision: 1 }));
		globalThis.fetch = async () => Response.json({ settings: { version: 1 } });
		const router = { bfcacheId: "settings-tab", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
		const host = await mount(<><AppRouterContext.Provider value={router}><KeyboardShortcuts /></AppRouterContext.Provider><SettingsDialogBody initialSection="general" onClose={() => {}} /></>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const start = q(host, "settings-nav-general")!;
		const button = keyboardFocusable(q(host, "update-button")!);
		assert.equal(button.textContent, "Downloading…");
		/** Tab from `from` until focus is on the button (or a full lap): the controls passed on the way. */
		const tabToButton = async (from: HTMLElement) => {
			await act(async () => { from.focus(); });
			const passed: Element[] = [];
			for (let i = 0; i < 40 && document.activeElement !== button; i++) {
				const before = document.activeElement;
				const tab = await keyTab(before as HTMLElement);
				assert.equal(tab.defaultPrevented, true, "native Tab stays prevented");
				if (document.activeElement === before || passed.includes(document.activeElement!)) break;
				passed.push(document.activeElement!);
			}
			return passed;
		};
		const passed = await tabToButton(start);
		assert.equal(document.activeElement, button, "a Tab sequence from the General nav lands on the busy button");
		assert.ok(passed.every((element) => q(host, "settings-dialog")!.contains(element)), "through Settings' own controls");
		assert.equal(button.getAttribute("data-state"), "instant-open", "and its tooltip (the percent) opens on keyboard focus");
		await keyTab(button);
		assert.notEqual(document.activeElement, button, "the next Tab moves on");
		assert.ok(q(host, "settings-dialog")!.contains(document.activeElement), "within Settings");
		assert.deepEqual([b.calls.check, b.calls.download, b.calls.install], [0, 0, 0], "moving through it presses nothing");
		// An idle button is in the same order.
		await b.push(state({ status: "idle", revision: 2 }));
		await tabToButton(start);
		assert.equal(document.activeElement, button);
	});

	it("Tab goes through every control of Settings → Providers and wraps, a link nested in a row's button included", async () => {
		bridge(state({ status: "idle", revision: 1 }));
		const { AUTH_KEYS } = await import("../src/core/auth-keys.ts");
		const keys = AUTH_KEYS.map((info) => ({ id: info.id, info, present: false, masked: null, source: "none", shadowedByEnv: false }));
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url === "/api/keys") return Response.json({ keys, providers: [] });
			if (url === "/api/settings") return Response.json({ settings: { version: 1 } });
			return Response.json({}, { status: 404 });
		};
		const router = { bfcacheId: "settings-tab-keys", back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
		const host = await mount(<><AppRouterContext.Provider value={router}><KeyboardShortcuts /></AppRouterContext.Provider><SettingsDialogBody initialSection="keys" onClose={() => {}} /></>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		const dialog = q(host, "settings-dialog")!;
		const nested = [...dialog.querySelectorAll<HTMLElement>("button a[href]")];
		assert.ok(nested.length > 0, "Providers has links nested in its rows' buttons (Deepgram's key ↗)");
		const start = q(host, "settings-nav-general")!;
		await act(async () => { start.focus(); });
		const visits: Element[] = [];
		for (let i = 0; i < 200; i++) {
			const before = document.activeElement as HTMLElement;
			await keyTab(before);
			assert.notEqual(document.activeElement, before, `Tab moved on from step ${i}`);
			if (document.activeElement === start) break;
			visits.push(document.activeElement!);
		}
		assert.equal(document.activeElement, start, "a full lap wraps back to the start");
		for (const link of nested) assert.equal(visits.filter((element) => element === link).length, 1, "each nested link is one stop of the lap");
		assert.equal(new Set(visits).size, visits.length, "no control is visited twice in a lap");
		assert.ok(visits.length > nested.length + 5, "the controls after the links are reached");
	});

	it("opening Settings on General never checks", async () => {
		const b = bridge();
		globalThis.fetch = async () => Response.json({ settings: { version: 1 } });
		await mount(<SettingsDialogBody initialSection="general" onClose={() => {}} />);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
		assert.equal(q(document, "settings-nav-general")!.getAttribute("aria-current"), "true");
		assert.ok(q(document, "row-version")); assert.equal(b.calls.check, 0);
	});
});
