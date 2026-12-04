"use client";

import { CodeView } from "../CodeView";
import { MermaidDiagram } from "../markdown/MermaidDiagram";

export function MermaidPreview({ text }: { text: string }) {
  return (
    <div className="file-preview-mermaid">
      <MermaidDiagram code={text} fallback={<CodeView code={text} language={null} />} />
    </div>
  );
}
