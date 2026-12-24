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

/**
 * A video found in Scarlet's default video folder (Movies/Scarlet or Videos/Scarlet) or another folder
 * the editor enabled in Settings › Media › Video folders. Paths stay on their computer; peers only see an opaque id.
 */
export interface FolderVideoItem {
  id: string;
  name: string;
  /** Display name of the folder holding this video (e.g. `Scarlet`, `Downloads`, `Movies`, or a custom folder name). */
  folderName: string;
  /** True when the video is inside Scarlet's default video folder where transferred videos are saved. */
  isDefaultFolder?: boolean;
  /** Length in seconds, when known. */
  duration?: number;
  /** Size on disk in bytes. */
  size?: number;
  /** Last modified time on disk (ISO 8601). */
  modifiedAt?: string;
  /** Content fingerprint when known, so duplicates between folders and projects show once. */
  hash?: string;
}

export type VideoDirectoryIcon = "folder" | "film" | "download" | "monitor" | "home" | "drive";
export type VideoDirectoryGroup = "drives" | "more";

export interface VideoDirectory {
  id: string;
  name: string;
  icon?: VideoDirectoryIcon;
  group?: VideoDirectoryGroup;
  detail?: string;
}

export interface LibraryMediaResponse {
  canBrowseFolders?: boolean;
  directories?: VideoDirectory[];
  nextOffset?: number;
  folderWarning?: string;
  /** Earlier versions can list their videos but cannot copy them into a project on the requesting computer. */
  canSendVideos?: boolean;
  /** This computer can verify a shared video before the editor creates a project. */
  canCheckFolderVideos?: boolean;
  projects: LibraryMediaProject[];
  /** Videos discovered in Scarlet's default video folder and any additional enabled folders. */
  folderVideos?: FolderVideoItem[];
}

/** One local folder shown in Settings › Media › Video folders (local desktop session only — never sent over a link). */
export interface VideoFolderEntry {
  path: string;
  name: string;
  exists: boolean;
  enabled: boolean;
}

export interface VideoFoldersResponse {
  /** Home folder on this computer, used locally to show clean relative folder locations. */
  homeDir?: string;
  /** Scarlet's default video folder (`~/Movies/Scarlet` on macOS, `~/Videos/Scarlet` on Windows/Linux). Always included. */
  defaultFolder: { path: string; name: string; exists: boolean };
  /** Standard OS folders on this computer (Movies/Videos, Downloads, Desktop). */
  standardFolders: VideoFolderEntry[];
  /** Additional custom folders added by the editor. */
  customFolders: VideoFolderEntry[];
}
