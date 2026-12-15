import { PreferenceSelect } from "../ui/PreferenceSelect";
import { readSettings, saveSettings } from "../../lib/settingsSaves";
import { useCallback, useEffect, useState } from "react";
import type { VideoFoldersResponse } from "@scarlet/shared";
import { errorMessage } from "../../lib/client";
import { computerApi } from "../../lib/computerApi";
import { desktop, isDesktop } from "../../lib/desktop";
import { Icon, InlineError, Toggle } from "../ui/primitives";

const revealLabel = /Mac/.test(navigator.userAgent) ? "Show in Finder" : /Windows/.test(navigator.userAgent) ? "Show in Explorer" : "Show in folder";

function collapseTrail(parts: readonly string[]): string {
  if (parts.length <= 3) return parts.join(" › ");
  return [parts[0], "…", parts[parts.length - 2], parts[parts.length - 1]].join(" › ");
}

function stripHomePrefix(normalized: string, homeDir?: string): string | null {
  if (homeDir) {
    const cleanHome = homeDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (cleanHome) {
      const ci = /^[A-Za-z]:\//.test(cleanHome) || cleanHome.startsWith("/Users/");
      const left = ci ? normalized.toLowerCase() : normalized;
      const right = ci ? cleanHome.toLowerCase() : cleanHome;
      if (left === right) return "";
      if (left.startsWith(right + "/")) return normalized.slice(cleanHome.length + 1);
    }
  }
  const match = normalized.match(/^(?:\/(?:Users|home)\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(?:\/(.*))?$/i);
  return match ? (match[1] ?? "") : null;
}

/**
 * Format a local folder path as a plain, Finder/Explorer-style breadcrumb (`Movies › Scarlet`, `Home › Downloads`,
 * `Samsung T7 › Clips › YouTube Footage`) with middle shortening for deeply nested folders so the folder name
 * and its parent stay readable. The full raw path remains in the hover tooltip.
 */
export function formatFolderLocation(path: string, homeDir?: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return path;

  const homeRel = stripHomePrefix(normalized, homeDir);
  if (homeRel !== null) {
    const rel = homeRel.split("/").filter(Boolean);
    if (rel.length === 0) return "Home";
    if (rel[0] === "Library" && rel[1] === "Mobile Documents" && rel[2] === "com~apple~CloudDocs") {
      return collapseTrail(["iCloud Drive", ...rel.slice(3)]);
    }
    if (rel.length === 1) return `Home › ${rel[0]}`;
    return collapseTrail(rel);
  }

  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return path;
  // External drives on macOS (`/Volumes/Drive/...`) and Linux (`/media/<user>/Drive/...`, `/run/media/<user>/Drive/...`).
  if (parts[0] === "Volumes" && parts.length >= 2) {
    return collapseTrail(parts.slice(1));
  }
  if (parts[0] === "media" && parts.length >= 3) {
    return collapseTrail(parts.slice(2));
  }
  if (parts[0] === "run" && parts[1] === "media" && parts.length >= 4) {
    return collapseTrail(parts.slice(3));
  }
  return collapseTrail(parts);
}

function sameFolder(a: string, b: string): boolean {
  const norm = (value: string) => value.replace(/[\\/]+$/, "");
  const left = norm(a);
  const right = norm(b);
  return /Mac|Windows/.test(navigator.userAgent) ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Settings › Media › Video folders: shows Scarlet's default video folder (where videos transferred from other
 * computers are saved) and lets the editor choose extra folders on this computer to include when selecting videos
 * from another computer.
 */
export function VideoFoldersSettings() {
  const [mode, setMode] = useState<"off" | "folders" | "computer">("off");
  const [info, setInfo] = useState<VideoFoldersResponse | null>(null);
  const [configured, setConfigured] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    const api = computerApi();
    if (typeof api.videoFolders !== "function") return;
    try {
      const [folders, settingsRes] = await Promise.all([api.videoFolders(), readSettings()]);
      setMode(settingsRes.settings.videoBrowsing ?? "off");
      setInfo(folders);
      setConfigured(settingsRes.settings.remoteVideoFolders ?? []);
      setError("");
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    let live = true;
    const api = computerApi();
    if (typeof api.videoFolders !== "function") return;
    void Promise.all([api.videoFolders(), readSettings()])
      .then(([folders, settingsRes]) => {
        if (!live) return;
        setMode(settingsRes.settings.videoBrowsing ?? "off");
        setInfo(folders);
        setConfigured(settingsRes.settings.remoteVideoFolders ?? []);
      })
      .catch(e => {
        if (live) setError(errorMessage(e));
      });
    return () => { live = false; };
  }, []);

  const saveFolders = async (next: string[]) => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const res = await saveSettings({ remoteVideoFolders: next });
      setConfigured(res.settings.remoteVideoFolders ?? []);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const toggleFolder = (path: string, enabled: boolean) => {
    const next = enabled
      ? (configured.some(p => sameFolder(p, path)) ? configured : [...configured, path])
      : configured.filter(p => !sameFolder(p, path));
    void saveFolders(next);
  };

  const addFolder = async () => {
    if (saving) return;
    setError("");
    setNotice("");
    try {
      const picked = await desktop.pickFolder("Choose a video folder");
      if (!picked) return;
      if (info && sameFolder(picked, info.defaultFolder.path)) {
        setNotice("Scarlet’s default video folder is already included.");
        return;
      }
      if (configured.some(p => sameFolder(p, picked))) {
        setNotice("That folder is already included.");
        return;
      }
      await saveFolders([...configured, picked]);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  if (typeof computerApi().videoFolders !== "function") return null;
  if (!info && error) return <InlineError>{error}</InlineError>;

  return (
    <section className="card transcription-preferences video-folders" aria-labelledby="video-folders-heading">
      <div className="transcription-header">
        <div className="transcription-heading">
          <span className="transcription-glyph"><Icon name="folder" size={20} /></span>
          <div>
            <h2 id="video-folders-heading">Video folders</h2>
            <p>Folders on this computer whose videos appear when selecting footage from your other computers.</p>
          </div>
        </div>
        {isDesktop() && (
          <div className="flex items-center shrink-0">
            <button type="button" className="btn-ghost" disabled={saving || !info} onClick={() => void addFolder()}>
              Add folder…
            </button>
          </div>
        )}
      </div>

      <div className="video-folder-row">
        <div className="video-folder-info">
          <div className="video-folder-name-row"><strong>Browse from linked computers</strong></div>
          <p className="text-xs text-muted mt-1">Linked computers can see folder names, preview videos and copy selected videos. Whole computer includes connected drives. Originals stay untouched.</p>
          <p className="text-xs text-muted mt-1">Off keeps the existing list of videos from projects and the folders below.</p>
        </div>
        <PreferenceSelect label="Browse from linked computers" value={mode} disabled={!info || saving}
          options={[{ value: "off", label: "Off" }, { value: "folders", label: "Folders below" }, { value: "computer", label: "Whole computer" }]}
          onChange={next => {
            setSaving(true);
            setError("");
            void saveSettings({ videoBrowsing: next }).then(res => setMode(res.settings.videoBrowsing ?? "off"))
              .catch(e => setError(errorMessage(e))).finally(() => setSaving(false));
          }} />
      </div>
      {/* The default folder and the three standard folders always precede All media.
          Give them their normal space before the filesystem check returns. */}
      {!info ? <div className="video-folders-list">
        <span className="sr-only" role="status">Loading video folders…</span>
        {[0, 1, 2, 3].map(i => <div className="video-folder-row" aria-hidden key={i}>
          <div className="video-folder-info">
            <div className="video-folder-name-row">
              <strong className="w-20 rounded bg-raised">&nbsp;</strong>
              {i === 0 && <span className="video-folder-badge invisible">&nbsp;</span>}
            </div>
            <small><span className="video-folder-path w-36 rounded bg-raised">&nbsp;</span></small>
          </div>
        </div>)}
      </div> : <div className="video-folders-list">
        <div className="video-folder-row is-default">
          <div className="video-folder-info">
            <div className="video-folder-name-row">
              <strong>{info.defaultFolder.name}</strong>
              <span className="video-folder-badge">Default</span>
            </div>
            <small title={info.defaultFolder.path}>
              <span className="video-folder-path">{formatFolderLocation(info.defaultFolder.path, info.homeDir)}</span>
              <span className="video-folder-hint">· Transferred videos are saved here</span>
            </small>
          </div>
          {isDesktop() && info.defaultFolder.exists && (
            <button
              type="button"
              className="btn-quiet video-folder-action"
              title={revealLabel}
              onClick={() => { setError(""); void desktop.revealPath(info.defaultFolder.path).catch(e => setError(errorMessage(e))); }}
            >
              {revealLabel}
            </button>
          )}
        </div>

        {info.standardFolders.map(folder => (
          <div key={folder.path} className={`video-folder-row${!folder.exists ? " is-missing" : ""}`}>
            <div className="video-folder-info">
              <div className="video-folder-name-row">
                <strong>{folder.name}</strong>
                {!folder.exists && <span className="all-media-missing">Missing</span>}
              </div>
              <small title={folder.path}>
                <span className="video-folder-path">{formatFolderLocation(folder.path, info.homeDir)}</span>
              </small>
            </div>
            <Toggle
              checked={folder.enabled}
              disabled={saving || (!folder.exists && !folder.enabled)}
              label={`Include ${folder.name}`}
              onChange={on => toggleFolder(folder.path, on)}
            />
          </div>
        ))}

        {info.customFolders.map(folder => (
          <div key={folder.path} className={`video-folder-row is-custom${!folder.exists ? " is-missing" : ""}`}>
            <div className="video-folder-info">
              <div className="video-folder-name-row">
                <strong title={folder.name}>{folder.name}</strong>
                {!folder.exists && <span className="all-media-missing">Missing</span>}
              </div>
              <small title={folder.path}>
                <span className="video-folder-path">{formatFolderLocation(folder.path, info.homeDir)}</span>
              </small>
            </div>
            <button
              type="button"
              className="btn-quiet video-folder-remove"
              disabled={saving}
              aria-label={`Remove ${folder.name}`}
              onClick={() => toggleFolder(folder.path, false)}
            >
              <Icon name="x" size={12} />Remove
            </button>
          </div>
        ))}
      </div>}

      {notice && <p className="video-folders-notice" role="status">{notice}</p>}
      {error && <div className="px-5 pb-4"><InlineError>{error}</InlineError></div>}
    </section>
  );
}
