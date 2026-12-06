import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { StyleGuideRecord } from "@scarlet/shared";
import { BUILTIN_STYLE_GUIDES, builtinStyleGuideByName, type BuiltinStyleGuide } from "../lib/builtinStyleGuides";
import { errorMessage } from "../lib/client";
import { computerApi } from "../lib/computerApi";
import { desktop, isDesktop } from "../lib/desktop";
import { useDeviceList } from "../lib/linkedDevices";
import { isActiveTask } from "../lib/taskRun";
import { useFileDropTarget } from "../lib/uiHooks";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { useUiStore } from "../stores/ui";
import { Dropdown, MenuItem } from "../components/shell/WorkspaceNavigation";
import { ConfirmDialog, EmptyState, ErrorState, Icon, InlineError, Loading, SectionTitle, Spinner } from "../components/ui/primitives";
import { SyncStatus } from "../components/ui/SyncStatus";
import { StyleSpecimen } from "./style-guide/StyleSpecimen";

const JSON_FILE = /\.json$/i;

function guideMetaSummary(guide: StyleGuideRecord): string {
  const parts: string[] = [];
  if (guide.transitions.length) parts.push(`${guide.transitions.length} ${guide.transitions.length === 1 ? "transition" : "transitions"}`);
  if (guide.graphics.length) parts.push(`${guide.graphics.length} ${guide.graphics.length === 1 ? "graphic" : "graphics"}`);
  if (guide.sounds.length) parts.push(`${guide.sounds.length} ${guide.sounds.length === 1 ? "sound" : "sounds"}`);
  if (guide.colorLook) parts.push("Color look");
  return parts.join(" · ");
}

/** The ⋯ menu on a style's card, beside the card's link so a press on it doesn't open the style. */
function StyleActions({ guide }: { guide: StyleGuideRecord }) {
  const remove = useStyleGuidesStore(s => s.remove);
  const [confirmDelete, setConfirmDelete] = useState(false);
  return <>
    <div className="style-guide-actions">
      <Dropdown label={`Actions for @${guide.name}`} align="right" width={144}
        button={<span className="btn-icon" title="Style actions"><Icon name="more" size={18} /></span>}>
        {close => <>
          <MenuItem to={`/settings/styles/${guide.id}`}>Edit</MenuItem>
          <MenuItem danger onClick={() => { close(); setConfirmDelete(true); }}>Delete</MenuItem>
        </>}
      </Dropdown>
    </div>
    <ConfirmDialog
      open={confirmDelete}
      onClose={() => setConfirmDelete(false)}
      title={`Delete style “@${guide.name}”?`}
      body="Scarlet will stop using this style and remove its attached files and preview."
      confirmLabel="Delete"
      danger
      onConfirm={async () => {
        // The gallery doesn't follow a style's chat, so whether Scarlet is on it is read now, as its own page knows it.
        const { edits } = await computerApi().styleGuide(guide.id);
        if (edits?.some(edit => isActiveTask(edit.state))) throw new Error("Wait for Scarlet to finish updating this style.");
        await remove(guide.id);
      }}
    />
  </>;
}

export function StyleGuidesPage() {
  const navigate = useNavigate();
  const styleGuides = useStyleGuidesStore(s => s.styleGuides);
  const status = useStyleGuidesStore(s => s.status);
  const error = useStyleGuidesStore(s => s.error);
  const load = useStyleGuidesStore(s => s.load);
  const create = useStyleGuidesStore(s => s.create);
  const learnEnabled = useUiStore(s => !!s.alphaFeatures.learnFromVideos);
  const { view: devices } = useDeviceList();
  const [q, setQ] = useState("");
  const [importing, setImporting] = useState(false);
  const [importErr, setImportErr] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (status === "idle") void load();
  }, [status, load]);

  const handleFiles = async (items: Array<File | { path: string }>) => {
    if (!items.length || importing) return;
    setImportErr(null);

    // If a single JSON file is dropped/picked, try instant structured import first.
    if (items.length === 1) {
      const only = items[0]!;
      const name = only instanceof File ? only.name : only.path.split(/[\\/]/).pop() || "";
      if (JSON_FILE.test(name)) {
        setImporting(true);
        try {
          const res = await computerApi().importStyleGuideFile(only, { name });
          if (res.imported) {
            useStyleGuidesStore.getState().apply(res.styleGuide);
            navigate(`/settings/styles/${res.styleGuide.id}`, {
              state: { importedFrom: name },
            });
            return;
          }
        } catch (e) {
          setImportErr(errorMessage(e));
          return;
        } finally {
          setImporting(false);
        }
      }
    }

    // Any other settings document (.md, .yaml, .txt, .pdf, .cube, custom .json, logos, fonts)
    // opens a new style with the file staged in chat for Scarlet to read and apply.
    navigate("/settings/styles/new", { state: { initialFiles: items } });
  };

  const { over: dropping, dropProps } = useFileDropTarget(
    paths => void handleFiles(paths.map(path => ({ path }))),
    files => void handleFiles(Array.from(files)),
    { ignoreChildLeave: true },
  );

  const pickFile = async () => {
    if (isDesktop()) {
      const picked = await desktop.pickFile("Import a style file (.json, .md, .yaml, .pdf, or .cube)").catch(() => null);
      if (picked) void handleFiles([{ path: picked }]);
      return;
    }
    fileInputRef.current?.click();
  };

  const query = q.trim().toLowerCase();
  const filtered = query
    ? styleGuides.filter(g => g.name.toLowerCase().includes(query) || g.description.toLowerCase().includes(query))
    : styleGuides;

  const existingByName = new Map(styleGuides.map(g => [g.name.toLowerCase(), g]));

  const useBuiltin = async (preset: BuiltinStyleGuide) => {
    const existing = existingByName.get(preset.name);
    if (existing) {
      navigate(`/settings/styles/${existing.id}`);
      return;
    }
    if (adding) return;
    setAdding(preset.name);
    setAddError(null);
    try {
      const created = await create({
        name: preset.name,
        description: preset.description,
        instructions: preset.instructions,
        captionStyle: preset.captionStyle,
        transitions: preset.transitions,
        ...(preset.graphics?.length ? { graphics: preset.graphics } : {}),
        sounds: preset.sounds,
        colorLook: preset.colorLook,
      });
      navigate(`/settings/styles/${created.id}`);
    } catch (e) {
      setAddError(errorMessage(e));
    } finally {
      setAdding(null);
    }
  };

  if (status === "loading" && !styleGuides.length) return <Loading label="Loading styles…" />;
  if (status === "error" && !styleGuides.length) return <ErrorState title="Couldn’t load styles" body={error ?? undefined} onRetry={() => void load()} />;

  return (
    <section aria-label="Styles" className={`style-guides-drop-shell ${dropping ? "is-dropping" : ""}`}>
      <div {...dropProps} className="relative">
        <SectionTitle right={
          <div className="flex items-center gap-2">
            {learnEnabled && (
              <Link className="btn-ghost" to="/settings/learn/new">
                <Icon name="film" size={12} /> Learn from videos
              </Link>
            )}
            <button type="button" className="btn-ghost" disabled={importing} onClick={() => void pickFile()}>
              <Icon name="upload" size={12} /> {importing ? "Importing…" : "Import file"}
            </button>
            <Link className="btn-primary" to="/settings/styles/new">
              <Icon name="plus" size={12} /> New style
            </Link>
          </div>
        }>
          <span className="section-title-with-sync">
            Styles
            <SyncStatus query={{ devices, kinds: ["style"] }} />
          </span>
        </SectionTitle>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="sr-only"
          aria-label="Import style file"
          onChange={e => {
            const files = Array.from(e.target.files ?? []);
            if (files.length) void handleFiles(files);
            e.target.value = "";
          }}
        />
        <p className="mb-4 text-muted">
          Your default style applies automatically. Type <span className="font-mono text-fg">@name</span> in chat or in a skill to use another, or drop a style file (<span className="font-mono text-fg">.json</span>, <span className="font-mono text-fg">.md</span>, <span className="font-mono text-fg">.yaml</span>, <span className="font-mono text-fg">.pdf</span>, or <span className="font-mono text-fg">.cube</span>) anywhere here.
        </p>

        <InlineError>{importErr}</InlineError>

        {styleGuides.length > 6 && (
          <div className="skill-search relative">
            <span className="absolute left-2 top-1/2 -translate-y-1/2 text-dim">
              <Icon name="search" size={12} />
            </span>
            <input
              className="field pl-7 w-52 py-1"
              placeholder="Search styles…"
              value={q}
              onChange={e => setQ(e.target.value)}
              aria-label="Search styles"
            />
          </div>
        )}

        {styleGuides.length > 0 && (
          filtered.length === 0 ? (
            <EmptyState icon="image" title="No styles match" />
          ) : (
            <div className="style-guides-grid">
              {filtered.map(guide => {
                const fallbackPreset = !guide.preview ? builtinStyleGuideByName(guide.name) : undefined;
                const meta = guideMetaSummary(guide);
                return (
                  <div key={guide.id} className="style-guide-entry">
                    <Link to={`/settings/styles/${guide.id}`} className="style-guide-card">
                      <div className="style-guide-thumb">
                        {guide.preview ? (
                          <img
                            src={computerApi().styleGuidePreviewUrl(guide.id, guide.preview.updatedAt)}
                            alt={`Preview of @${guide.name}`}
                            loading="lazy"
                          />
                        ) : fallbackPreset ? (
                          <StyleSpecimen preset={fallbackPreset} />
                        ) : (
                          <span className="style-guide-thumb-empty">No preview yet</span>
                        )}
                      </div>
                      <div className="style-guide-card-body">
                        <div className="style-guide-card-head">
                          <span className="style-guide-slug">@{guide.name}</span>
                          {guide.isDefault && <span className="style-guide-default-badge">Default</span>}
                        </div>
                        <p className="style-guide-desc">
                          {guide.description || "Describe a style in chat to render a preview."}
                        </p>
                        {meta && <div className="style-guide-card-meta">{meta}</div>}
                      </div>
                    </Link>
                    <StyleActions guide={guide} />
                  </div>
                );
              })}
            </div>
          )
        )}

        <div className={styleGuides.length > 0 ? "mt-6" : "mt-5"}>
          <div className="flex items-baseline justify-between gap-2 mb-3">
            <h3 className="font-medium">Built-in styles</h3>
            <span className="text-[12px] text-dim">Start from a preset and customize it in chat</span>
          </div>
          <InlineError>{addError}</InlineError>
          <div className="style-guides-grid style-guides-builtins">
            {BUILTIN_STYLE_GUIDES.map(preset => {
              const added = existingByName.has(preset.name);
              const busy = adding === preset.name;
              return (
                <button
                  key={preset.name}
                  type="button"
                  className="style-guide-card style-guide-starter text-left"
                  disabled={!!adding}
                  onClick={() => void useBuiltin(preset)}
                >
                  <div className="style-guide-thumb">
                    <StyleSpecimen preset={preset} />
                  </div>
                  <div className="style-guide-card-body">
                    <div className="style-guide-card-head">
                      <span className="style-guide-slug">@{preset.name}</span>
                      <span className="style-guide-focus-badge">
                        {busy ? <Spinner className="size-3" /> : added ? "Added" : preset.focus}
                      </span>
                    </div>
                    <p className="style-guide-desc">{preset.description}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {dropping && (
          <div className="sg-drop-overlay" aria-hidden="true">
            Drop a style file (.json, .md, .yaml, .pdf, or .cube) to import or create a style
          </div>
        )}
      </div>
    </section>
  );
}
