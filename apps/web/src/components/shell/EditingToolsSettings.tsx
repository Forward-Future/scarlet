import { EDITING_TOOL_GROUPS } from "@scarlet/shared";
import { Icon, SectionTitle } from "../ui/primitives";

export function EditingToolsSettings() {
  return (
    <section aria-label="Editing tools" className="tool-settings">
      <SectionTitle>Editing tools</SectionTitle>
      <p className="mb-3 text-muted">The tools Scarlet can use depend on your request and setup.</p>
      <ul className="skill-list card divide-y divide-line/60">
        {EDITING_TOOL_GROUPS.map(group => (
          <li key={group.title} className="tool-setting-row">
            <div className="skill-row-name">{group.title}</div>
            <p className="text-muted text-description leading-[1.45] max-w-[620px]">{group.description}</p>
          </li>
        ))}
      </ul>
      <details className="tool-inventory">
        <summary className="fold"><Icon name="chevron" size={12} />View all tool names</summary>
        <dl>
          {EDITING_TOOL_GROUPS.map(group => <div key={group.title}>
            <dt>{group.title}</dt>
            <dd>{group.tools.map(tool => <code key={tool}>{tool}</code>)}</dd>
          </div>)}
        </dl>
      </details>
    </section>
  );
}
