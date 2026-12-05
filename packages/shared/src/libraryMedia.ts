/**
 * Every file the editor added to their projects on one computer, project by project, for Settings › Media › All media.
 * Files Scarlet made itself (graphics it drew, sounds it added) are left out: this is the editor's own footage.
 */
export interface LibraryMediaFile {
  id: string;
  /** The name it was added under, usually the original file's. */
  name: string;
  kind: "video" | "audio" | "image";
  /** Length in seconds, for video and sound. */
  duration?: number;
  /** Size on disk in bytes, when the file is there. */
  size?: number;
  /** When it was added to the project. */
  addedAt?: string;
  /** `linked`: left where it was on disk. `library`: copied into the project's folder. */
  storage: "library" | "linked";
  /** The file can't be found where Scarlet keeps it. */
  missing?: boolean;
  /** Scarlet couldn't read this file when it was imported. */
  failed?: boolean;
  /** Content fingerprint, when known, so duplicate copies across projects can be recognized. */
  hash?: string;
  /** Where the file is, for showing it in its folder. Only this computer's own files carry it: paths stay on their computer. */
  file?: string;
}

export interface LibraryMediaProject {
  id: string;
  name: string;
  updatedAt?: string;
  files: LibraryMediaFile[];
}

export interface LibraryMediaResponse {
  projects: LibraryMediaProject[];
}
