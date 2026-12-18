// Proposal's side of the Google Drive hand-off: list the jobs whose folder has an Estimate.xlsx
// (filed there by XL) and download one, so it can go through the same reader as a picked file.
import {
  connectDrive,
  isDriveConnected,
  listJobEntries,
  downloadFile,
  saveFileInFolder,
  listFilesNameContains,
  listFolderFiles,
  type DriveJobEntry,
  type DriveFolderFile,
} from './googleDrive';
import type { Proposal, ProposalDriveJob } from '../types';

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || '';
const JOBS_FOLDER_NAME = 'JQC Jobs';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const driveConfigured = Boolean(CLIENT_ID);
export { isDriveConnected };
export type { DriveJobEntry };

export const connectGoogleDrive = () => connectDrive(CLIENT_ID);

/** Jobs that have an estimate filed in Drive, newest first. */
export async function listEstimateJobs(): Promise<DriveJobEntry[]> {
  const all = await listJobEntries({ clientId: CLIENT_ID, folderName: JOBS_FOLDER_NAME });
  return all.filter((j) => j.estimateFileId);
}

export async function downloadEstimateFile(job: DriveJobEntry): Promise<File> {
  if (!job.estimateFileId) throw new Error('That job has no estimate in Drive yet.');
  const blob = await downloadFile(CLIENT_ID, job.estimateFileId);
  return new File([blob], `${job.name} - Estimate.xlsx`, { type: XLSX_MIME });
}

// ---- The finished proposal: a PDF and an editable copy, filed in the job's own Drive folder --------------
const PROPOSAL_PDF = 'Proposal.pdf';
const PROPOSAL_JSON = 'Proposal.json';
const PROPOSAL_TYPE = 'nextlevel-proposal';
const DRIVE_CFG = { clientId: CLIENT_ID, folderName: JOBS_FOLDER_NAME };

/**
 * One estimate option of a job (or the job's saved proposal): its Excel and/or saved proposal. A job with two
 * estimates ("Estimate.xlsx" and "Estimate - Tile.xlsx") gives two of these, one per option.
 */
export type LoadableJob = DriveJobEntry & { proposalFileId: string | null; option: string };

/** "Estimate - Tile.xlsx" -> "Tile", "Estimate.xlsx" -> "". Null when the name is not one of ours. */
function optionOf(fileName: string, word: 'Estimate' | 'Proposal', ext: string): string | null {
  if (fileName === `${word}${ext}`) return '';
  const m = fileName.match(new RegExp(`^${word} - (.+)\\${ext}$`));
  return m ? m[1].trim() : null;
}

/** The proposal's file names for a job option: "Proposal.pdf", or "Proposal - Tile.pdf". */
export function proposalFileNames(option?: string): { pdf: string; json: string } {
  const o = (option || '').trim();
  return o ? { pdf: `Proposal - ${o}.pdf`, json: `Proposal - ${o}.json` } : { pdf: PROPOSAL_PDF, json: PROPOSAL_JSON };
}

/** Every job in Drive, newest first (used to pick the job a proposal belongs to). */
export async function listAllJobs(): Promise<DriveJobEntry[]> {
  return listJobEntries(DRIVE_CFG);
}

/** Jobs with an estimate and/or a saved proposal, for the Load Job Information list. */
export async function listLoadableJobs(): Promise<LoadableJob[]> {
  const [all, estimateFiles, proposalFiles] = await Promise.all([
    listAllJobs(),
    listFilesNameContains(CLIENT_ID, 'Estimate'),
    listFilesNameContains(CLIENT_ID, 'Proposal'),
  ]);
  // folder -> option -> newest file, for the estimates and the saved proposals.
  const group = (files: typeof estimateFiles, word: 'Estimate' | 'Proposal', ext: string) => {
    const out = new Map<string, Map<string, { id: string; modifiedTime: string }>>();
    for (const f of files) {
      const option = optionOf(f.name, word, ext);
      if (option === null) continue;
      for (const p of f.parents) {
        const byOption = out.get(p) ?? new Map();
        const had = byOption.get(option.toLowerCase());
        if (!had || f.modifiedTime > had.modifiedTime) byOption.set(option.toLowerCase(), { ...f, option });
        out.set(p, byOption);
      }
    }
    return out;
  };
  const estimates = group(estimateFiles, 'Estimate', '.xlsx');
  const proposals = group(proposalFiles, 'Proposal', '.json');
  const rows: LoadableJob[] = [];
  for (const j of all) {
    if (!j.folderId) continue;
    const est = estimates.get(j.folderId) ?? new Map();
    const pro = proposals.get(j.folderId) ?? new Map();
    const keys = [...new Set([...est.keys(), ...pro.keys()])].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
    for (const key of keys) {
      const e = est.get(key) as { id: string; option: string } | undefined;
      const p = pro.get(key) as { id: string; option: string } | undefined;
      rows.push({ ...j, option: e?.option ?? p?.option ?? '', estimateFileId: e?.id ?? null, proposalFileId: p?.id ?? null });
    }
  }
  return rows;
}

/**
 * Files the finished proposal in the job's Drive folder: Proposal.json (the editable copy) and Proposal.pdf.
 * Each save replaces the one before, so the folder always holds the latest. Returns the job as it is now
 * (the folder is looked up again if the remembered one is gone).
 */
export async function fileProposal(job: ProposalDriveJob, proposal: Proposal, pdf: Blob): Promise<ProposalDriveJob> {
  const put = async (j: ProposalDriveJob) => {
    const envelope = JSON.stringify(
      { type: PROPOSAL_TYPE, version: 1, savedAt: new Date().toISOString(), proposal: { ...proposal, driveJob: j } },
      null,
      1,
    );
    const names = proposalFileNames(j.option);
    await saveFileInFolder(CLIENT_ID, j.folderId as string, names.json, 'application/json', envelope);
    await saveFileInFolder(CLIENT_ID, j.folderId as string, names.pdf, 'application/pdf', pdf);
  };
  if (job.folderId) {
    try {
      await put(job);
      return job;
    } catch {
      // the folder may have been moved or deleted: look the job up again below
    }
  }
  const found = (await listAllJobs()).find((j) => j.jobId === job.jobId);
  if (!found || !found.folderId) {
    throw new Error('That job folder was not found in Google Drive. Pick the job again.');
  }
  const resolved: ProposalDriveJob = { jobId: job.jobId, name: found.name, folderId: found.folderId, option: job.option };
  await put(resolved);
  return resolved;
}

/** Reads a saved proposal (Proposal.json) back from Drive. */
export async function readSavedProposal(fileId: string): Promise<Proposal> {
  const blob = await downloadFile(CLIENT_ID, fileId);
  let parsed: { type?: string; proposal?: Proposal } | null = null;
  try {
    parsed = JSON.parse(await blob.text());
  } catch {
    parsed = null;
  }
  const p = parsed && parsed.type === PROPOSAL_TYPE ? parsed.proposal : undefined;
  if (!p || !p.clientInfo || !Array.isArray(p.categories)) throw new Error('That saved proposal could not be read.');
  return p;
}

// ---- The job folder as Field & Desk filed it: the job's information, its pictures, and the files in the folder -----------
export interface JobPhoto { id: string; dataUrl?: string; caption?: string; note?: string; timestamp?: string }
export interface JobProject {
  name?: string; customer?: string; phone?: string; email?: string; address?: string; date?: string;
  jobDesc?: string; jobNotes?: string; scratch?: Array<{ id: string; text: string }>; photos?: JobPhoto[];
}
export interface JobFolderInfo { files: DriveFolderFile[]; project: JobProject | null; quotes: DriveFolderFile[]; receipts: DriveFolderFile[] }

/** Lists a job's folder and reads the job file in it (job.json). Nothing is changed in Drive. */
export async function loadJobFolder(folderId: string): Promise<JobFolderInfo> {
  const files = await listFolderFiles(CLIENT_ID, folderId);
  const jf = files.find((f) => !f.isFolder && f.name === 'job.json');
  let project: JobProject | null = null;
  if (jf) {
    try {
      const parsed = JSON.parse(await (await downloadFile(CLIENT_ID, jf.id)).text());
      if (parsed && parsed.type === 'nextlevel-job' && parsed.project) project = parsed.project as JobProject;
    } catch {
      project = null;
    }
  }
  // XL files quote sheets and receipts in sub-folders of the job folder (named Price Quotes and Receipts)
  const sub = async (word: string) => {
    const fo = files.find((f) => f.isFolder && f.name.toLowerCase().includes(word));
    return fo ? (await listFolderFiles(CLIENT_ID, fo.id)).filter((f) => !f.isFolder) : [];
  };
  const [quotes, receipts] = await Promise.all([sub('quote'), sub('receipt')]);
  return { files, project, quotes, receipts };
}
export type { DriveFolderFile };

/** The bytes of a file in a job folder (a quote sheet, a receipt picture). */
export const getJobFileBlob = (fileId: string) => downloadFile(CLIENT_ID, fileId);
