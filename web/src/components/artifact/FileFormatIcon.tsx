import { ArtifactFile } from "../icons";
import { resolveFileFormatIcon, type FileFormatIconId } from "../../lib/fileFormatIcon";

/**
 * Official file-format icons on a shared 24×24 grid.
 *
 * Uses authentic vendor/format brand silhouettes and colors (PDF red, Word
 * blue, Excel green, PowerPoint orange, TypeScript blue, JavaScript yellow,
 * Python blue/gold, React cyan, HTML5 orange, CSS3 blue, Docker whale, etc.)
 * so every file list and preview header across Sessions, Tasks, Projects, and
 * Automations identifies file formats at a glance.
 */
function renderFormatSvg(id: FileFormatIconId, size: number) {
  const svgProps = {
    xmlns: "http://www.w3.org/2000/svg",
    viewBox: "0 0 24 24",
    width: size,
    height: size,
    className: "file-format-icon",
    "data-format": id,
    "aria-hidden": true as const,
    focusable: "false" as const,
  };

  switch (id) {
    case "pdf":
      return (
        <svg {...svgProps}>
          <path d="M5 2h9l5 5v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" fill="#E53935" />
          <path d="M14 2v5h5" fill="#FFCDD2" />
          <path
            d="M7.2 17.4c.8-.3 2.1-1.1 3.3-2.6.9-1.1 1.6-2.5 2-3.7-.3-1-.6-2.2-.3-3 .2-.5.7-.7 1.1-.4.5.4.5 1.4.1 2.7.5 1.1 1.3 2.2 2.2 2.9 1-.1 2.1-.1 2.5.4.4.5.1 1.2-.6 1.3-.9.1-2-.4-2.8-1-1.2.3-2.6.8-3.8 1.3-.9 1.3-1.8 2.4-2.6 2.6-.7.2-1.3-.3-1.1-.5Z"
            fill="none"
            stroke="#FFFFFF"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "word":
      return (
        <svg {...svgProps}>
          <rect x="3" y="2" width="18" height="20" rx="2.5" fill="#2B579A" />
          <path d="M6.4 8h1.9l1.4 5.7L11.2 8h1.6l1.5 5.7L15.7 8h1.9l-2.3 8.5h-1.8L12 10.9l-1.5 5.6H8.7L6.4 8Z" fill="#FFFFFF" />
        </svg>
      );

    case "excel":
      return (
        <svg {...svgProps}>
          <rect x="3" y="2" width="18" height="20" rx="2.5" fill="#217346" />
          <path d="M14 6h5v12h-5z" fill="#33C481" opacity="0.35" />
          <path d="M7.4 8h2.2l2.4 3.4L14.4 8h2.2l-3.4 4.5 3.6 4.5h-2.3L12 13.6 9.5 17H7.2l3.6-4.5L7.4 8Z" fill="#FFFFFF" />
        </svg>
      );

    case "powerpoint":
      return (
        <svg {...svgProps}>
          <rect x="3" y="2" width="18" height="20" rx="2.5" fill="#D24726" />
          <path
            d="M8.5 7.5h4.3c2.1 0 3.5 1.2 3.5 3.1 0 1.9-1.4 3.2-3.5 3.2h-2.2V17H8.5V7.5Zm2.1 1.7v2.9h2c1 0 1.6-.6 1.6-1.45 0-.9-.6-1.45-1.6-1.45h-2Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "csv":
      return (
        <svg {...svgProps}>
          <rect x="3" y="3" width="18" height="18" rx="2.5" fill="#16A34A" />
          <path d="M3 8.5h18M3 13.5h18M9.5 8.5v12.5M15 8.5v12.5" stroke="#FFFFFF" strokeWidth="1.5" />
        </svg>
      );

    case "markdown":
      return (
        <svg {...svgProps}>
          <rect x="2" y="4.5" width="20" height="15" rx="2.5" fill="#334155" />
          <path
            d="M5.2 15.5v-7h1.9l2.1 2.7 2.1-2.7h1.9v7h-1.8v-4.2l-2.2 2.7-2.2-2.7v4.2H5.2Zm11.7 0-2.6-3h1.7V8.5h1.8v4h1.7l-2.6 3Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "typescript":
      return (
        <svg {...svgProps}>
          <rect x="2" y="2" width="20" height="20" rx="2.5" fill="#3178C6" />
          <path
            d="M6.2 11.4h6.4v1.7h-2.3V19H8.4v-5.9H6.2v-1.7Zm12.4 1.9c-.6-.4-1.2-.6-1.8-.6-.8 0-1.3.3-1.3.8 0 .5.4.7 1.5 1.1 1.6.5 2.4 1.2 2.4 2.5 0 1.6-1.3 2.6-3.3 2.6-1.1 0-2.2-.3-2.9-.8l.7-1.6c.7.4 1.4.7 2.2.7.9 0 1.4-.3 1.4-.9 0-.5-.4-.8-1.5-1.1-1.6-.5-2.4-1.3-2.4-2.5 0-1.5 1.2-2.5 3.1-2.5.9 0 1.8.2 2.5.6l-.6 1.7Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "javascript":
      return (
        <svg {...svgProps}>
          <rect x="2" y="2" width="20" height="20" rx="2.5" fill="#F7DF1E" />
          <path
            d="M11.6 16.7c0 1.8-1 2.7-2.7 2.7-1.1 0-1.9-.4-2.4-1.2l1.4-.9c.3.5.6.8 1 .8.5 0 .8-.2.8-1v-5.7h1.9v5.3Zm6.9-3.4c-.5-.4-1.1-.6-1.7-.6-.7 0-1.2.3-1.2.8 0 .5.4.7 1.4 1.1 1.6.5 2.3 1.2 2.3 2.5 0 1.6-1.2 2.5-3.1 2.5-1.2 0-2.2-.4-2.8-1.1l1.1-1.3c.5.5 1.1.8 1.8.8.7 0 1.2-.3 1.2-.8 0-.5-.4-.7-1.4-1.1-1.5-.5-2.3-1.2-2.3-2.5 0-1.5 1.2-2.4 2.9-2.4 1 0 1.8.3 2.4.8l-.6 1.3Z"
            fill="#1E1E1E"
          />
        </svg>
      );

    case "react":
      return (
        <svg {...svgProps}>
          <circle cx="12" cy="12" r="2.1" fill="#087EA4" />
          <g fill="none" stroke="#087EA4" strokeWidth="1.5">
            <ellipse cx="12" cy="12" rx="9.5" ry="3.9" />
            <ellipse cx="12" cy="12" rx="9.5" ry="3.9" transform="rotate(60 12 12)" />
            <ellipse cx="12" cy="12" rx="9.5" ry="3.9" transform="rotate(120 12 12)" />
          </g>
        </svg>
      );

    case "python":
      return (
        <svg {...svgProps}>
          <path
            d="M11.9 2.5c-4.4 0-4.1 1.9-4.1 1.9v2h4.2v.6H6.1S3 6.7 3 11.1s2.7 4.2 2.7 4.2h1.6v-2.1s-.1-2.7 2.6-2.7h4.3s2.5 0 2.5-2.4V4.9s.4-2.4-4.8-2.4ZM9.6 4.2a.85.85 0 1 1 0 1.7.85.85 0 0 1 0-1.7Z"
            fill="#3776AB"
          />
          <path
            d="M12.1 21.5c4.4 0 4.1-1.9 4.1-1.9v-2H12v-.6h5.9s3.1.3 3.1-4.1-2.7-4.2-2.7-4.2h-1.6v2.1s.1 2.7-2.6 2.7H9.8s-2.5 0-2.5 2.4v3.2s-.4 2.4 4.8 2.4Zm2.3-1.7a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7Z"
            fill="#FFD43B"
          />
        </svg>
      );

    case "html":
      return (
        <svg {...svgProps}>
          <path d="M3.5 2.5h17l-1.5 16.8L12 21.5l-7-2.2L3.5 2.5Z" fill="#E34F26" />
          <path d="M12 4.1v15.6l5.6-1.6 1.2-14H12Z" fill="#EF652A" />
          <path d="M7.2 7.2h9.6l-.2 2.1H9.5l.2 2.2h6.7l-.6 5.9-3.8 1.1-3.8-1.1-.3-2.9h2.1l.1 1.3 1.9.5 1.9-.5.2-2.3H7.8l-.6-6.3Z" fill="#FFFFFF" />
        </svg>
      );

    case "css":
      return (
        <svg {...svgProps}>
          <path d="M3.5 2.5h17l-1.5 16.8L12 21.5l-7-2.2L3.5 2.5Z" fill="#1572B6" />
          <path d="M12 4.1v15.6l5.6-1.6 1.2-14H12Z" fill="#33A9DC" />
          <path d="M7.2 7.2h9.6l-.2 2.1h-4.6l-.1 1.1h4.5l-.6 6.8-3.8 1.1-3.8-1.1-.3-2.9H10l.1 1.3 1.9.5 1.9-.5.2-2.3H7.7l-.2-2h4.5l.1-1.1H7.4l-.2-2.1Z" fill="#FFFFFF" />
        </svg>
      );

    case "sass":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#CC6699" />
          <path d="M15.4 9.1c-.4-.7-1.4-1.2-2.7-1.2-1.9 0-3.3.9-3.3 2.1 0 1.1 1.1 1.7 2.8 2 2.4.5 3.6 1.3 3.6 2.9 0 1.9-1.7 3.2-4.2 3.2-1.8 0-3.2-.6-4-1.6l1.2-1.3c.6.7 1.6 1.2 2.8 1.2 1.3 0 2.2-.5 2.2-1.3 0-.8-.7-1.2-2.4-1.6-2.5-.5-3.9-1.4-3.9-3.1 0-2 1.8-3.4 4.4-3.4 1.7 0 3.1.5 3.9 1.4l-1.4.7Z" fill="#FFFFFF" />
        </svg>
      );

    case "json":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#F59E0B" />
          <path
            d="M9.8 6.8c-1.4 0-2 .7-2 2v1.6c0 .8-.4 1.3-1.2 1.6.8.3 1.2.8 1.2 1.6v1.6c0 1.3.6 2 2 2v-1.5c-.5 0-.7-.3-.7-.8v-1.5c0-.9-.4-1.5-1.1-1.4.7-.1 1.1-.6 1.1-1.4V9.1c0-.5.2-.8.7-.8V6.8Zm4.4 0v1.5c.5 0 .7.3.7.8v1.5c0 .8.4 1.3 1.1 1.4-.7-.1-1.1.5-1.1 1.4v1.5c0 .5-.2.8-.7.8v1.5c1.4 0 2-.7 2-2v-1.6c0-.8.4-1.3 1.2-1.6-.8-.3-1.2-.8-1.2-1.6V8.8c0-1.3-.6-2-2-2Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "yaml":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#CB171E" />
          <path d="M7.3 7.2h2.2l2.5 4.4 2.5-4.4h2.2l-3.7 6.3V17h-2v-3.5L7.3 7.2Z" fill="#FFFFFF" />
        </svg>
      );

    case "xml":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#F97316" />
          <path d="M8.7 8.5 5.3 12l3.4 3.5M15.3 8.5 18.7 12l-3.4 3.5M13.2 7.5l-2.4 9" fill="none" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case "go":
      return (
        <svg {...svgProps}>
          <rect x="2" y="4" width="20" height="16" rx="3" fill="#00ADD8" />
          <path
            d="M8.8 12.1h3v2.5c-.7.6-1.8 1-3 1-2.2 0-3.8-1.5-3.8-3.6s1.6-3.6 3.9-3.6c1.2 0 2.2.4 2.9 1.1l-1.1 1.2c-.5-.5-1.1-.7-1.7-.7-1.2 0-2.1.9-2.1 2s.9 2 2.1 2c.5 0 1-.1 1.3-.4v-.5H8.8v-1Zm7.5-3.7c2 0 3.4 1.5 3.4 3.6s-1.4 3.6-3.4 3.6-3.4-1.5-3.4-3.6 1.4-3.6 3.4-3.6Zm0 1.6c-1 0-1.6.8-1.6 2s.6 2 1.6 2 1.6-.8 1.6-2-.6-2-1.6-2Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "rust":
      return (
        <svg {...svgProps}>
          <circle cx="12" cy="12" r="9.2" fill="#CE422B" />
          <circle cx="12" cy="12" r="6.3" fill="none" stroke="#FFFFFF" strokeWidth="1.4" strokeDasharray="2.5 1.8" />
          <path d="M9.4 8.5h3.5c1.4 0 2.3.7 2.3 1.9 0 .9-.5 1.5-1.3 1.8l1.6 3.3h-2l-1.4-3h-1v3H9.4v-7Zm1.7 1.4v1.4h1.5c.6 0 .9-.3.9-.7s-.3-.7-.9-.7h-1.5Z" fill="#FFFFFF" />
        </svg>
      );

    case "java":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#E76F00" />
          <path d="M7.5 12h7.5v3.2a3 3 0 0 1-3 3h-1.5a3 3 0 0 1-3-3V12Zm7.5.8h1.4a1.5 1.5 0 0 1 0 3H15M9.5 9.5c0-1 .9-1.2.9-2.2M12.5 9.5c0-1 .9-1.2.9-2.2" fill="none" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case "kotlin":
      return (
        <svg {...svgProps}>
          <path d="M3 3h18l-9 9 9 9H3V3Z" fill="#7F52FF" />
          <path d="M3 3h9l-9 9V3Z" fill="#C711E1" />
        </svg>
      );

    case "swift":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#F05138" />
          <path
            d="M17.3 15.6c.7-1.6.5-3.8-.8-5.7-.9-1.3-2.1-2.3-3.4-3.1 1.2 1.7 1.6 3.5 1.1 5-1.5-.9-3.1-2.1-4.5-3.5.9 1.6 2.1 3 3.4 4.1-1.7-.6-3.4-1.5-5-2.8 1.2 1.9 3 3.5 5.1 4.4-1.5.5-3.2.4-4.9-.4 1.5 1.9 4.2 3.1 6.9 2.6.8-.1 1.6-.5 2.2-.3.5.1.8.4 1.1.7.1-.4-.4-.9-1.2-1Z"
            fill="#FFFFFF"
          />
        </svg>
      );

    case "ruby":
      return (
        <svg {...svgProps}>
          <path d="M6.5 4h11l3.5 5-9 11.5L3 9l3.5-5Z" fill="#CC342D" />
          <path d="M6.5 4 9 9h6l2.5-5M3 9h18M9 9l3 11.5L15 9" fill="none" stroke="#FFFFFF" strokeWidth="1.15" strokeLinejoin="round" opacity="0.85" />
        </svg>
      );

    case "php":
      return (
        <svg {...svgProps}>
          <ellipse cx="12" cy="12" rx="10" ry="6.8" fill="#777BB4" />
          <path d="M6.2 14.8v-5.6h2.2c1.1 0 1.7.6 1.7 1.6 0 1.1-.7 1.7-1.8 1.7H7.4v2.3H6.2Zm1.2-3.4h.9c.5 0 .8-.2.8-.6s-.3-.6-.8-.6h-.9v1.2Zm3.4 3.4V8.5h1.2v2.1h1.5V8.5h1.2v6.3h-1.2v-2.9H12v2.9h-1.2Zm5.1 0v-5.6h2.2c1.1 0 1.7.6 1.7 1.6 0 1.1-.7 1.7-1.8 1.7h-.9v2.3h-1.2Zm1.2-3.4h.9c.5 0 .8-.2.8-.6s-.3-.6-.8-.6h-.9v1.2Z" fill="#FFFFFF" />
        </svg>
      );

    case "c":
      return (
        <svg {...svgProps}>
          <path d="M12 2.2 20.5 7v10L12 21.8 3.5 17V7L12 2.2Z" fill="#5C6BC0" />
          <path d="M15.4 10.1a4 4 0 1 0 0 3.8" fill="none" stroke="#FFFFFF" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );

    case "cpp":
      return (
        <svg {...svgProps}>
          <path d="M12 2.2 20.5 7v10L12 21.8 3.5 17V7L12 2.2Z" fill="#00599C" />
          <path d="M12.8 10.1a3.6 3.6 0 1 0 0 3.8" fill="none" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
          <path d="M14.2 12h2.4M15.4 10.8v2.4M17.4 12h2.2M18.5 10.9v2.2" stroke="#FFFFFF" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );

    case "csharp":
      return (
        <svg {...svgProps}>
          <path d="M12 2.2 20.5 7v10L12 21.8 3.5 17V7L12 2.2Z" fill="#68217A" />
          <path d="M12.6 10.1a3.6 3.6 0 1 0 0 3.8" fill="none" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
          <path d="M14.7 10.5v3M16.7 10.5v3M14 11.4h3.4M14 12.7h3.4" stroke="#FFFFFF" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );

    case "shell":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="3.5" width="19" height="17" rx="2.5" fill="#2F855A" />
          <path d="M6.8 9.2 10.3 12l-3.5 2.8M12 15h5" fill="none" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case "sql":
      return (
        <svg {...svgProps}>
          <ellipse cx="12" cy="6.2" rx="7.5" ry="3" fill="#336791" />
          <path d="M4.5 6.2v11.6c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3V6.2" fill="#336791" />
          <path d="M4.5 6.2c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3M4.5 11.8c0 1.7 3.4 3 7.5 3s7.5-1.3 7.5-3" fill="none" stroke="#FFFFFF" strokeWidth="1.35" opacity="0.85" />
        </svg>
      );

    case "docker":
      return (
        <svg {...svgProps}>
          <path d="M6 10.5h2.4V13H6v-2.5Zm3 0h2.4V13H9v-2.5Zm3 0h2.4V13H12v-2.5Zm-3-3h2.4V10H9V7.5Zm3 0h2.4V10H12V7.5Zm0-3h2.4V7H12V4.5Z" fill="#2496ED" />
          <path d="M21.4 12.1c-.7-.5-1.7-.6-2.5-.4-.2-.9-.8-1.7-1.6-2.2l-.3-.2-.2.3c-.4.7-.5 1.8-.1 2.7-.4.2-1.1.5-2.1.5H3.2l-.1.4c-.2 1.5.1 3.1 1 4.4 1 1.4 2.6 2.1 4.8 2.1 4.6 0 8-2.1 9.6-6 .7 0 2.1 0 2.8-1.3l.1-.3Z" fill="#2496ED" />
        </svg>
      );

    case "git":
      return (
        <svg {...svgProps}>
          <path d="M21.3 11.1 12.9 2.7a1.3 1.3 0 0 0-1.8 0l-1.8 1.8 2.2 2.2a1.5 1.5 0 0 1 1.9 1.9l2.1 2.1a1.5 1.5 0 1 1-.9.9l-2-2v5.2a1.5 1.5 0 1 1-1.3-.1V9.5a1.5 1.5 0 0 1-.8-2L8.4 5.4 2.7 11.1a1.3 1.3 0 0 0 0 1.8l8.4 8.4a1.3 1.3 0 0 0 1.8 0l8.4-8.4a1.3 1.3 0 0 0 0-1.8Z" fill="#F05032" />
        </svg>
      );

    case "graphql":
      return (
        <svg {...svgProps}>
          <path d="M12 3.2 19.6 7.6v8.8L12 20.8 4.4 16.4V7.6L12 3.2Z" fill="none" stroke="#E10098" strokeWidth="1.6" />
          <path d="M12 3.2 4.4 16.4h15.2L12 3.2Z" fill="none" stroke="#E10098" strokeWidth="1.4" />
          <circle cx="12" cy="3.2" r="1.7" fill="#E10098" />
          <circle cx="19.6" cy="7.6" r="1.7" fill="#E10098" />
          <circle cx="19.6" cy="16.4" r="1.7" fill="#E10098" />
          <circle cx="12" cy="20.8" r="1.7" fill="#E10098" />
          <circle cx="4.4" cy="16.4" r="1.7" fill="#E10098" />
          <circle cx="4.4" cy="7.6" r="1.7" fill="#E10098" />
        </svg>
      );

    case "vue":
      return (
        <svg {...svgProps}>
          <path d="M2.5 4h4l5.5 9.5L17.5 4h4L12 20.5 2.5 4Z" fill="#41B883" />
          <path d="M6.5 4h3.2L12 8l2.3-4h3.2L12 13.5 6.5 4Z" fill="#35495E" />
        </svg>
      );

    case "svelte":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#FF3E00" />
          <path d="M15.4 8.5c-1.1-1.5-3.2-1.9-4.7-.9L8 9.3a3 3 0 0 0-.8 4.1l.4.5a2.8 2.8 0 0 0 .3.3l-.3.3a3 3 0 0 0 .8 4.1c1.1.8 2.6.8 3.8 0l2.7-1.7a3 3 0 0 0 .8-4.1l-.4-.5-.3-.3.3-.3a3 3 0 0 0 .1-3.2Z" fill="none" stroke="#FFFFFF" strokeWidth="1.7" strokeLinejoin="round" />
        </svg>
      );

    case "astro":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#FF5D01" />
          <path d="M12 6 7 17.5h2.5l1-2.5h3l1 2.5H17L12 6Zm0 4.5 1 2.7h-2l1-2.7Z" fill="#FFFFFF" />
        </svg>
      );

    case "jupyter":
      return (
        <svg {...svgProps}>
          <path d="M4.5 8.5c2.2-2.2 12.8-2.2 15 0" fill="none" stroke="#F37626" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M4.5 15.5c2.2 2.2 12.8 2.2 15 0" fill="none" stroke="#F37626" strokeWidth="2.3" strokeLinecap="round" />
          <circle cx="18.2" cy="5.5" r="1.7" fill="#6E6E6E" />
          <circle cx="6.2" cy="18.8" r="1.4" fill="#6E6E6E" />
          <circle cx="17.8" cy="19.2" r="1.1" fill="#6E6E6E" />
        </svg>
      );

    case "mermaid":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="#FF3670" />
          <path d="M6.5 8.5c2.5 0 4.2 1.5 5.5 4 1.3-2.5 3-4 5.5-4v2.3c-1.8 0-3.2 1.4-4 3.4V17h-3v-2.8c-.8-2-2.2-3.4-4-3.4V8.5Z" fill="#FFFFFF" />
        </svg>
      );

    case "svg":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#FFB13B" />
          <circle cx="12" cy="6.8" r="1.6" fill="#FFFFFF" />
          <circle cx="17.2" cy="12" r="1.6" fill="#FFFFFF" />
          <circle cx="12" cy="17.2" r="1.6" fill="#FFFFFF" />
          <circle cx="6.8" cy="12" r="1.6" fill="#FFFFFF" />
          <path d="M12 6.8 17.2 12 12 17.2 6.8 12Z" fill="none" stroke="#FFFFFF" strokeWidth="1.5" />
        </svg>
      );

    case "image":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="3.5" width="19" height="17" rx="2.5" fill="#0EA5E9" />
          <circle cx="8.2" cy="8.7" r="1.8" fill="#FFFFFF" />
          <path d="M4.5 18 9.8 12.5l3.2 3.2 2.5-2.6L19.5 18H4.5Z" fill="#FFFFFF" />
        </svg>
      );

    case "audio":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#8B5CF6" />
          <path d="M6.5 10.5v3M9.2 8v8M12 6.5v11M14.8 8.5v7M17.5 10.5v3" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );

    case "video":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="3.5" width="19" height="17" rx="3" fill="#EC4899" />
          <path d="M10 8.5 16 12l-6 3.5V8.5Z" fill="#FFFFFF" />
        </svg>
      );

    case "archive":
      return (
        <svg {...svgProps}>
          <rect x="3" y="2.5" width="18" height="19" rx="2.5" fill="#D97706" />
          <path d="M12 4.5v2M10.5 7.5h1.5M12 9.5h1.5M10.5 11.5h1.5M12 13.5h1.5" stroke="#FFFFFF" strokeWidth="1.7" strokeLinecap="round" />
          <rect x="9.8" y="15.5" width="4.4" height="3.2" rx="0.8" fill="#FFFFFF" />
        </svg>
      );

    case "font":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#6366F1" />
          <path d="M6 16.5 9.2 7.5h1.9l3.2 9h-1.8l-.7-2.2H8.5l-.7 2.2H6Zm3-3.7h2.3L10.15 9.5 9 12.8Zm6.4 3.8c-1.1 0-1.8-.7-1.8-1.7 0-1.1.8-1.7 2.2-1.8l1.2-.1v-.4c0-.6-.4-1-1.1-1-.6 0-1 .3-1.1.8h-1.5c.1-1.2 1.1-2 2.7-2 1.7 0 2.6.8 2.6 2.2v3.9h-1.5v-.8c-.4.6-1 .9-1.7.9Zm.4-1.2c.7 0 1.2-.5 1.2-1.1v-.4l-1 .1c-.6.1-.9.3-.9.7 0 .4.3.7.7.7Z" fill="#FFFFFF" />
        </svg>
      );

    case "config":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#64748B" />
          <circle cx="12" cy="12" r="2.7" fill="none" stroke="#FFFFFF" strokeWidth="1.7" />
          <path d="M12 6.5v1.6M12 15.9v1.6M6.5 12h1.6M15.9 12h1.6M8.1 8.1l1.1 1.1M14.8 14.8l1.1 1.1M15.9 8.1l-1.1 1.1M9.2 14.8l-1.1 1.1" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );

    case "diff":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#475569" />
          <path d="M8.5 7.5v4.5M6.25 9.75h4.5" stroke="#4ADE80" strokeWidth="1.9" strokeLinecap="round" />
          <path d="M13.25 14.75h4.5" stroke="#F87171" strokeWidth="1.9" strokeLinecap="round" />
        </svg>
      );

    case "text":
      return (
        <svg {...svgProps}>
          <path d="M5 2h9l5 5v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" fill="#64748B" />
          <path d="M14 2v5h5" fill="#CBD5E1" />
          <path d="M7 11h10M7 14.2h10M7 17.4h6.5" stroke="#FFFFFF" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );

    case "code":
      return (
        <svg {...svgProps}>
          <rect x="2.5" y="2.5" width="19" height="19" rx="3" fill="#6366F1" />
          <path d="M9 8.5 5.5 12 9 15.5M15 8.5 18.5 12 15 15.5" fill="none" stroke="#FFFFFF" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );

    case "generic":
      return <ArtifactFile size={size} />;
  }
}

export function FileFormatIcon({
  name,
  contentType,
  size,
}: {
  name: string;
  contentType?: string;
  size: number;
}) {
  const id = resolveFileFormatIcon(name, contentType);
  return renderFormatSvg(id, size);
}
