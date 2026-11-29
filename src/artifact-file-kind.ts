export type ArtifactPreviewKind = "text" | "markdown" | "json" | "html" | "binary";

/** What an artifact's bytes are, as its list row shows it: a preview kind, refined where the row can tell more. */
export type ArtifactContentKind = ArtifactPreviewKind | "source" | "image" | "bundle";

export const ARTIFACT_BUNDLE_MEDIA_TYPE = "application/vnd.mandible.artifact-bundle+json";

/** How an artifact's bytes are previewed, from its media type and file name. */
export function artifactPreviewKind(mediaType: string, filename: string | null): ArtifactPreviewKind {
  const lowerMediaType = mediaType.toLowerCase();
  const lowerName = (filename ?? "").toLowerCase();
  if (lowerMediaType.includes("json") || lowerName.endsWith(".json")) return "json";
  if (lowerMediaType.includes("html") || lowerName.endsWith(".html") || lowerName.endsWith(".htm")) return "html";
  if (lowerMediaType.includes("markdown") || lowerName.endsWith(".md") || lowerName.endsWith(".markdown")) {
    return "markdown";
  }
  if (lowerMediaType.startsWith("text/") || [".txt", ".log", ".csv", ".tsv"].some((ext) => lowerName.endsWith(ext))) {
    return "text";
  }
  if (isSourceLikeFilename(lowerName)) return "text";
  return "binary";
}

/** What an artifact's bytes are, from its media type and file name. */
export function artifactContentKind(mediaType: string, filename: string | null): ArtifactContentKind {
  const lowerMediaType = mediaType.toLowerCase();
  if (lowerMediaType === ARTIFACT_BUNDLE_MEDIA_TYPE) return "bundle";
  if (lowerMediaType.startsWith("image/")) return "image";
  const preview = artifactPreviewKind(mediaType, filename);
  return preview === "text" && filename !== null && isSourceLikeFilename(filename) ? "source" : preview;
}

/** The extension of a file name's last segment, with its dot, lower-cased; empty for none or a leading dot alone. */
export function artifactFileExtension(filename: string): string {
  const basename = artifactBasename(filename);
  const index = basename.lastIndexOf(".");
  return index > 0 ? basename.slice(index) : "";
}

function artifactBasename(filename: string): string {
  const lower = filename.toLowerCase();
  return lower.split(/[\\/]/).pop() ?? lower;
}

const SOURCE_TEXT_EXTENSIONS = new Set([
  ".bash",
  ".c",
  ".cc",
  ".cfg",
  ".conf",
  ".cpp",
  ".css",
  ".env",
  ".fish",
  ".go",
  ".h",
  ".hpp",
  ".ini",
  ".java",
  ".jl",
  ".js",
  ".jsx",
  ".kt",
  ".kts",
  ".lua",
  ".mjs",
  ".php",
  ".py",
  ".r",
  ".rb",
  ".rs",
  ".scss",
  ".sh",
  ".sql",
  ".swift",
  ".toml",
  ".ts",
  ".tsx",
  ".yaml",
  ".yml",
  ".zsh",
]);

const SOURCE_TEXT_FILENAMES = new Set([
  ".dockerignore",
  ".env",
  ".gitignore",
  "dockerfile",
  "makefile",
]);


/** Whether a text file is source code or configuration, which keeps its lines, rather than prose. */
export function isSourceLikeFilename(filename: string): boolean {
  const basename = artifactBasename(filename);
  return SOURCE_TEXT_FILENAMES.has(basename) || SOURCE_TEXT_EXTENSIONS.has(artifactFileExtension(basename));
}

const TABULAR_OR_LOG_EXTENSIONS = new Set([".csv", ".log", ".tsv"]);

/** Whether a text file is prose: neither source, configuration, a table, nor a log. */
export function isProseTextFilename(filename: string): boolean {
  return !isSourceLikeFilename(filename) && !TABULAR_OR_LOG_EXTENSIONS.has(artifactFileExtension(filename));
}
