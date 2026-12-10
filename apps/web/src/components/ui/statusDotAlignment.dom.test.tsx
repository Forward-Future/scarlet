// @vitest-environment happy-dom
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import baseCss from "../../index.css?inline";
import simpleCss from "../../simple.css?inline";
import workspaceCss from "../../workspace.css?inline";
import { ComputerUpdates } from "../shell/ComputerUpdates";
import { ShortcutsSettings } from "../shell/ShortcutsSettings";
import { ExportStarNotice } from "../shell/ExportStarNotice";
import { exportDownload } from "../../lib/exportDownload";
import { ComputerIcon, ConnectedDot } from "./ComputerIcon";
import { resetShortcutsStore, useShortcutsStore } from "../../stores/shortcuts";
import { useUiStore } from "../../stores/ui";

let el: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  resetShortcutsStore();
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  localStorage.clear();
  resetShortcutsStore();
  useUiStore.setState(useUiStore.getInitialState());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps icons, labels, and version lines vertically aligned across status dots without horizontal shifts", async () => {
  const macbook = { name: "Matthew’s MacBook Pro", kind: "laptop" as const };
  const studio = { name: "Matthew’s Mac Studio", kind: "mac-studio" as const };
  const mini = { name: "Studio Mac mini", kind: "mac-mini" as const };

  // Customize one shortcut so ShortcutsSettings renders both unmodified and modified sibling rows.
  useShortcutsStore.getState().setBinding("reject", "Q");
  const download = exportDownload("studio", { renderId: "rnd_export", name: "Final.mp4", context: "cut" });
  useUiStore.setState({
    exportNotice: { path: "Final.mp4", format: "mp4", device: studio.name, download },
    exportStarNotice: "seen",
    wsStatus: "open",
  });

  const localUpdate = {
    ready: null,
    release: true,
    updating: null,
    percent: 0,
    restarting: false,
    canInstall: false,
    error: "",
    install: vi.fn(),
    clearRefusal: vi.fn(),
  } as unknown as Parameters<typeof ComputerUpdates>[0]["local"];

  const othersUpdate = {
    visible: true,
    checking: false,
    asking: false,
    pending: [] as string[],
    error: "",
    ready: [{ id: "studio", ...studio, version: "0.1.1113", ready: "0.1.1114", release: true }],
    computers: [
      { id: "studio", ...studio, version: "0.1.1113", ready: "0.1.1114", release: true },
      { id: "mini", ...mini, version: "0.1.1112", release: true, unavailable: "offline" as const },
    ],
    check: vi.fn(),
    refresh: vi.fn(),
    request: vi.fn(),
    requestOne: vi.fn(),
    clearError: vi.fn(),
  } as unknown as Parameters<typeof ComputerUpdates>[0]["others"];

  const check = {
    checking: false,
    waiting: false,
    failed: false,
    status: "No update ready",
    published: null,
    check: vi.fn(),
    download: vi.fn(),
  } as unknown as Parameters<typeof ComputerUpdates>[0]["check"];

  await act(async () => root.render(<>
    <div id="updates-fixture" className="update-popover card">
      <div className="update-popover-body">
        <ComputerUpdates local={localUpdate} others={othersUpdate} check={check} showHeading={false} />
      </div>
    </div>
    <div id="pills-fixture">
      <div className="pill-row">
        <span className="device-pill">
          <ComputerIcon device={macbook} size={12} />
          <span className="device-pill-name">{macbook.name}</span>
        </span>
      </div>
      <div className="pill-row">
        <span className="device-pill">
          <ComputerIcon device={studio} size={12} />
          <span className="device-pill-name">{studio.name}</span>
          <ConnectedDot />
        </span>
      </div>
      <div className="pill-row">
        <span className="device-pill">
          <ComputerIcon device={mini} size={12} />
          <span className="device-pill-name">{mini.name}</span>
          <span className="device-pill-status"> · Offline</span>
        </span>
      </div>
    </div>
    <div id="menu-device-fixture">
      <div className="simple-menu-device" data-state="disconnected">
        <span className="shrink-0">On </span>
        <ComputerIcon device={studio} size={12} />
        <span className="min-w-0 truncate">{studio.name}</span>
      </div>
      <div className="simple-menu-device" data-state="connected">
        <span className="shrink-0">On </span>
        <ComputerIcon device={studio} size={12} />
        <span className="min-w-0 truncate">{studio.name}</span>
        <ConnectedDot />
      </div>
    </div>
    <div id="project-info-fixture">
      <dl className="project-info-kv">
        <div className="project-info-kv-row is-device" data-state="online">
          <dt>Computer</dt>
          <dd className="project-info-menu-device">
            <span className="project-info-menu-device-name"><ComputerIcon device={studio} size={13} />{studio.name}</span>
          </dd>
        </div>
        <div className="project-info-kv-row is-device" data-state="offline">
          <dt>Computer</dt>
          <dd className="project-info-menu-device">
            <span className="project-info-menu-device-name"><ComputerIcon device={studio} size={13} />{studio.name}</span>
            <span className="project-info-menu-device-sep" aria-hidden="true">·</span>
            <span className="project-info-menu-device-detail">
              <span className="project-info-dot is-bad" aria-hidden="true" />
              Offline
            </span>
          </dd>
        </div>
      </dl>
    </div>
    <div id="shortcuts-fixture">
      <ShortcutsSettings />
    </div>
    <div id="export-notice-fixture">
      <ExportStarNotice />
    </div>
  </>));

  // DOM invariants: never nest connected dot inside computer-icon.
  expect(el.querySelector(".computer-icon .computer-connected")).toBeNull();
  const notice = el.querySelector("#export-notice-fixture")!;
  const ready = notice.innerHTML;
  const action = () => notice.querySelector(".export-notice-action")!;
  expect(action().textContent).toBe("Get file");
  await act(async () => download.setState({ busy: true, cancel: vi.fn(), progress: { bytes: 0 } }));
  expect(notice.querySelector("progress")?.hasAttribute("value")).toBe(false);
  await act(async () => download.setState({ progress: { bytes: 1, total: 5 } }));
  expect(action().textContent).toBe("Cancel copy");
  expect(action().parentElement?.querySelector("progress")?.value).toBe(1);
  expect(notice.textContent).toContain("Copying to this device");
  expect(notice.textContent).toContain("20%");

  if (process.platform !== "darwin") return;

  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${simpleCss}\n${workspaceCss}
      body { margin: 20px; background: var(--color-bg); color: var(--color-fg); font-family: var(--font-sans); font-size: 13px; }
      #updates-fixture { position: static; width: 380px; }
      #pills-fixture, #menu-device-fixture { width: 280px; }
      #project-info-fixture { width: 310px; }
      #shortcuts-fixture { width: 700px; }
      #export-notice-fixture, #export-ready { width: 1100px; }
    </style>${el.innerHTML}<div id="export-ready">${ready}</div>`;

  const measure = `(() => {
    const mid = r => (r.top + r.bottom) / 2;
    const textRect = node => {
      const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let t;
      while ((t = w.nextNode())) {
        if (t.textContent.trim().length > 0) {
          const range = document.createRange();
          range.selectNodeContents(t);
          return range.getBoundingClientRect();
        }
      }
      throw new Error("missing text node");
    };

    const updateRows = [...document.querySelectorAll("#updates-fixture .computer-update-row")].map(row => {
      const box = row.getBoundingClientRect();
      const icon = row.querySelector(".computer-icon svg").getBoundingClientRect();
      const name = textRect(row.querySelector(".computer-update-name"));
      const info = row.querySelector(".computer-update-info").getBoundingClientRect();
      const dotEl = row.querySelector(".computer-connected");
      const dot = dotEl ? dotEl.getBoundingClientRect() : null;
      return {
        rowLeft: box.left, iconLeft: icon.left, nameLeft: name.left, nameRight: name.right, nameMid: mid(name),
        infoLeft: info.left, dotLeft: dot ? dot.left : null, dotMid: dot ? mid(dot) : null,
      };
    });

    const pills = [...document.querySelectorAll("#pills-fixture .device-pill")].map(pill => {
      const icon = pill.querySelector(".computer-icon svg").getBoundingClientRect();
      const name = textRect(pill.querySelector(".device-pill-name"));
      const dotEl = pill.querySelector(".computer-connected");
      const dot = dotEl ? dotEl.getBoundingClientRect() : null;
      return {
        iconLeft: icon.left, iconMid: mid(icon), nameLeft: name.left, nameRight: name.right, nameMid: mid(name),
        dotLeft: dot ? dot.left : null, dotMid: dot ? mid(dot) : null,
      };
    });

    const menuDevices = [...document.querySelectorAll("#menu-device-fixture .simple-menu-device")].map(row => {
      const icon = row.querySelector(".computer-icon svg").getBoundingClientRect();
      const name = textRect(row.querySelector(".truncate"));
      const dotEl = row.querySelector(".computer-connected");
      const dot = dotEl ? dotEl.getBoundingClientRect() : null;
      return {
        iconLeft: icon.left, iconMid: mid(icon), nameLeft: name.left, nameRight: name.right, nameMid: mid(name),
        dotLeft: dot ? dot.left : null, dotMid: dot ? mid(dot) : null,
      };
    });

    const projectInfoRows = [...document.querySelectorAll("#project-info-fixture .project-info-kv-row")].map(row => {
      const label = row.querySelector("dt").getBoundingClientRect();
      const icon = row.querySelector(".computer-icon svg").getBoundingClientRect();
      const name = textRect(row.querySelector(".project-info-menu-device-name"));
      const dotEl = row.querySelector(".project-info-dot");
      const dot = dotEl ? dotEl.getBoundingClientRect() : null;
      return {
        labelLeft: label.left, iconLeft: icon.left, nameLeft: name.left, nameRight: name.right, nameMid: mid(name),
        dotLeft: dot ? dot.left : null, dotMid: dot ? mid(dot) : null,
      };
    });

    const keepRow = document.querySelector('#shortcuts-fixture [data-shortcut-id="keep"]');
    const rejectRow = document.querySelector('#shortcuts-fixture [data-shortcut-id="reject"]');
    const keepName = textRect(keepRow.querySelector(".shortcuts-row-name"));
    const rejectName = textRect(rejectRow.querySelector(".shortcuts-row-name"));
    const rejectDot = rejectRow.querySelector(".shortcuts-mod-dot").getBoundingClientRect();

    const exportDot = document.querySelector("#export-notice-fixture .computer-connected").getBoundingClientRect();
    const exportName = textRect(document.querySelector("#export-notice-fixture .computer-connected").parentElement);
    const noticeLayout = id => {
      const strip = document.querySelector(id + " .export-notice");
      const box = strip.getBoundingClientRect();
      return [box.height, ...[".export-notice-badge", "[data-log-private]", ".computer-connected", ".export-notice-action", ".export-notice-dismiss"].flatMap(selector => {
        const r = strip.querySelector(selector).getBoundingClientRect();
        return [r.left, r.top - box.top, r.width, r.height];
      })];
    };

    return {
      updateRows,
      pills,
      menuDevices,
      projectInfoRows,
      shortcuts: {
        keepLeft: keepName.left,
        rejectLeft: rejectName.left,
        rejectRight: rejectName.right,
        rejectMid: mid(rejectName),
        dotLeft: rejectDot.left,
        dotMid: mid(rejectDot),
      },
      exportNotice: {
        ready: noticeLayout("#export-ready"),
        copying: noticeLayout("#export-notice-fixture"),
        nameRight: exportName.right,
        nameMid: mid(exportName),
        dotLeft: exportDot.left,
        dotMid: mid(exportDot),
      },
    };
  })()`;

  const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "../../../test/measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 90_000,
  });

  type UpdateRow = { rowLeft: number; iconLeft: number; nameLeft: number; nameRight: number; nameMid: number; infoLeft: number; dotLeft: number | null; dotMid: number | null };
  type PillRow = { iconLeft: number; iconMid: number; nameLeft: number; nameRight: number; nameMid: number; dotLeft: number | null; dotMid: number | null };
  type InfoRow = { labelLeft: number; iconLeft: number; nameLeft: number; nameRight: number; nameMid: number; dotLeft: number | null; dotMid: number | null };
  const m = JSON.parse(output) as {
    updateRows: UpdateRow[];
    pills: PillRow[];
    menuDevices: PillRow[];
    projectInfoRows: InfoRow[];
    shortcuts: { keepLeft: number; rejectLeft: number; rejectRight: number; rejectMid: number; dotLeft: number; dotMid: number };
    exportNotice: { nameRight: number; nameMid: number; dotLeft: number; dotMid: number; ready: number[]; copying: number[] };
  };

  // 1. ComputerUpdates: all rows share identical flush-left icon, name, and info columns; green dot sits after the name.
  const [localRow, connectedRow, offlineRow] = m.updateRows;
  expect(Math.abs(localRow!.iconLeft - localRow!.rowLeft), "updates: icon sits flush-left with no reserved dot gutter").toBeLessThanOrEqual(0.5);
  expect(Math.abs(localRow!.iconLeft - connectedRow!.iconLeft), "updates: local vs connected iconLeft").toBeLessThanOrEqual(0.5);
  expect(Math.abs(localRow!.iconLeft - offlineRow!.iconLeft), "updates: local vs offline iconLeft").toBeLessThanOrEqual(0.5);
  expect(Math.abs(localRow!.nameLeft - connectedRow!.nameLeft), "updates: local vs connected nameLeft").toBeLessThanOrEqual(0.5);
  expect(Math.abs(localRow!.nameLeft - offlineRow!.nameLeft), "updates: local vs offline nameLeft").toBeLessThanOrEqual(0.5);
  expect(Math.abs(localRow!.infoLeft - connectedRow!.infoLeft), "updates: local vs connected infoLeft").toBeLessThanOrEqual(0.5);
  expect(connectedRow!.dotLeft!).toBeGreaterThan(connectedRow!.nameRight);
  expect(Math.abs(connectedRow!.dotMid! - connectedRow!.nameMid), "updates: dot vs name midpoint").toBeLessThanOrEqual(1);

  // 2. ProjectCard device pills: local, connected, and offline icons and names align identically.
  const [localPill, connectedPill, offlinePill] = m.pills;
  expect(Math.abs(localPill!.iconLeft - connectedPill!.iconLeft), "device-pill: local vs connected iconLeft").toBeLessThanOrEqual(0.5);
  expect(Math.abs(localPill!.iconLeft - offlinePill!.iconLeft), "device-pill: local vs offline iconLeft").toBeLessThanOrEqual(0.5);
  expect(Math.abs(localPill!.nameLeft - connectedPill!.nameLeft), "device-pill: local vs connected nameLeft").toBeLessThanOrEqual(0.5);
  expect(connectedPill!.dotLeft!).toBeGreaterThan(connectedPill!.nameRight);
  expect(Math.abs(connectedPill!.dotMid! - connectedPill!.nameMid), "device-pill: dot vs name midpoint").toBeLessThanOrEqual(1);

  // 3. SimpleHeader menu device line: icon and name never shift between disconnected and connected states.
  const [discMenu, connMenu] = m.menuDevices;
  expect(Math.abs(discMenu!.iconLeft - connMenu!.iconLeft), "simple-menu-device: iconLeft").toBeLessThanOrEqual(0.5);
  expect(Math.abs(discMenu!.nameLeft - connMenu!.nameLeft), "simple-menu-device: nameLeft").toBeLessThanOrEqual(0.5);
  expect(connMenu!.dotLeft!).toBeGreaterThan(connMenu!.nameRight);
  expect(Math.abs(connMenu!.dotMid! - connMenu!.nameMid), "simple-menu-device: dot vs name midpoint").toBeLessThanOrEqual(1);

  // 4. ProjectInfoPill Computer row: label stays flush-left, icon sits directly before the name, and offline dot sits beside Offline after the name.
  const [onlineInfo, offlineInfo] = m.projectInfoRows;
  expect(Math.abs(onlineInfo!.labelLeft - offlineInfo!.labelLeft), "project-info: online vs offline labelLeft").toBeLessThanOrEqual(0.5);
  expect(offlineInfo!.iconLeft, "project-info: icon sits before computer name").toBeLessThan(offlineInfo!.nameLeft);
  expect(offlineInfo!.dotLeft!).toBeGreaterThan(offlineInfo!.nameRight);
  expect(Math.abs(offlineInfo!.dotMid! - offlineInfo!.nameMid), "project-info: offline dot vs name midpoint").toBeLessThanOrEqual(1);

  // 5. ShortcutsSettings: customized dot sits after the action name, keeping all row labels flush-left aligned.
  expect(Math.abs(m.shortcuts.keepLeft - m.shortcuts.rejectLeft), "shortcuts: unmodified vs customized left").toBeLessThanOrEqual(0.5);
  expect(m.shortcuts.dotLeft).toBeGreaterThan(m.shortcuts.rejectRight);
  expect(Math.abs(m.shortcuts.dotMid - m.shortcuts.rejectMid), "shortcuts: mod dot vs name midpoint").toBeLessThanOrEqual(1);

  // 6. ExportStarNotice: connected dot sits after the computer name, centered vertically.
  expect(m.exportNotice.dotLeft).toBeGreaterThan(m.exportNotice.nameRight);
  expect(m.exportNotice.copying).toEqual(m.exportNotice.ready);
  expect(Math.abs(m.exportNotice.dotMid - m.exportNotice.nameMid), "export-notice: dot vs name midpoint").toBeLessThanOrEqual(1);
}, 120_000);
