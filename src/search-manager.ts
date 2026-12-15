import { spawn, ChildProcess } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { inflateRawSync } from 'zlib';
import path from 'path';
import fs from 'fs/promises';
import { validatePath } from './tools/filesystem.js';
import { capture } from './utils/capture.js';
import { getRipgrepPath } from './utils/ripgrep-resolver.js';
import { isExcelFile } from './utils/files/index.js';
import PizZip from 'pizzip';

const MAX_SEARCH_RECORD_BYTES = 1024 * 1024;
const MAX_SEARCH_RESULTS_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_SESSIONS = 64;
const MAX_OFFICE_DISCOVERY_ENTRIES = 10000;
const MAX_OFFICE_DOCUMENTS = 1000;
const MAX_OFFICE_DIRECTORY_DEPTH = 64;
const MAX_DOCX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_DOCX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_DOCX_ARCHIVE_ENTRIES = 4096;
const MAX_CONCURRENT_OFFICE_SEARCHES = 2;
let activeOfficeSearches = 0;

class OfficeDocumentSearchError extends Error {
  constructor(readonly filePath: string) { super('Office document could not be searched'); }
}
class OfficeDiscoveryLimitError extends Error {}
class OfficeDecompressionLimitError extends Error {
  constructor(readonly filePath: string) { super('Office decompression limit exceeded'); }
}

export interface SearchResult {
  file: string;
  line?: number;
  match?: string;
  type: 'file' | 'content';
}

export interface SearchSession {
  id: string;
  process: ChildProcess;
  results: SearchResult[];
  isComplete: boolean;
  isError: boolean;
  error?: string;
  startTime: number;
  lastReadTime: number;
  options: SearchSessionOptions;
  buffer: string;  // For processing incomplete JSON lines
  totalMatches: number;
  totalContextLines: number;  // Track context lines separately
  wasIncomplete?: boolean;  // NEW: Track if search was incomplete due to permissions/access issues
  processClosed?: boolean;
  pendingOffice?: number;
  officeAbort?: AbortController;
  releaseRequested?: boolean;
  stopRequested?: boolean;
  retainedResultBytes?: number;
}

export interface SearchSessionOptions {
  rootPath: string;
  pattern: string;
  searchType: 'files' | 'content';
  filePattern?: string;
  ignoreCase?: boolean;
  maxResults?: number;
  includeHidden?: boolean;
  contextLines?: number;
  timeout?: number;
  signal?: AbortSignal; // Internal startup cancellation; never serialized into tool arguments
  boundedResults?: number; // Internal cap; fail closed instead of silently dropping results
  earlyTermination?: boolean;  // Stop search early when exact filename match is found
  literalSearch?: boolean;     // Force literal string matching (-F flag) instead of regex
}

/**
 * Search Session Manager - handles ripgrep processes like terminal sessions
 * Supports both file search and content search with progressive results
 */export class SearchManager {
  private sessions = new Map<string, SearchSession>();
  private sessionCounter = 0;
  private startingSessions = 0;
  private oneShotSearches = 0;

  /**
   * Start a new search session (like start_process)
   * Returns immediately with initial state and results
   */

  async startSearch(options: SearchSessionOptions): Promise<{
    sessionId: string;
    isComplete: boolean;
    isError: boolean;
    error?: string;
    results: SearchResult[];
    totalResults: number;
    runtime: number;
  }> {
    if (this.sessions.size + this.startingSessions + this.oneShotSearches >= MAX_SEARCH_SESSIONS) {
      throw new Error(`Search session limit of ${MAX_SEARCH_SESSIONS} reached`);
    }
    this.startingSessions++;
    let reservationHeld = true;
    try {
    if (options.boundedResults === undefined) {
      options = { ...options, boundedResults: 5000 };
    }
    const sessionId = `search_${++this.sessionCounter}_${Date.now()}`;
    
    // Validate path first
    const validPath = await validatePath(options.rootPath);

    if (options.signal?.aborted) throw new Error('Search startup cancelled');

    // Build ripgrep arguments
    const args = this.buildRipgrepArgs({ ...options, rootPath: validPath });
    
    // Get ripgrep path with fallback resolution
    let rgPath: string;
    try {
      rgPath = await getRipgrepPath();
    } catch (err) {
      throw new Error(`Failed to locate ripgrep binary: ${err instanceof Error ? err.message : String(err)}`);
    }
    
    if (options.signal?.aborted) throw new Error('Search startup cancelled');

    // Start ripgrep process
    const rgProcess = spawn(rgPath, args, { windowsHide: true });  // Prevent visible console windows on Windows
    // A failed spawn can emit asynchronously even when no PID was assigned.
    rgProcess.on('error', () => {});

    if (!rgProcess.pid) {
      throw new Error('Failed to start ripgrep process');
    }

    // Create session
    const session: SearchSession = {
      id: sessionId,
      process: rgProcess,
      results: [],
      isComplete: false,
      isError: false,
      startTime: Date.now(),
      lastReadTime: Date.now(),
      options,
      buffer: '',
      totalMatches: 0,
      totalContextLines: 0,
      officeAbort: new AbortController()
    };

    this.sessions.set(sessionId, session);
    this.startingSessions--;
    reservationHeld = false;

    // Set up process event handlers
    this.setupProcessHandlers(session);

    // Start cleanup interval now that we have a session
    startCleanupIfNeeded();

    // Set up timeout if specified and auto-terminate
    // For exact filename searches, use a shorter default timeout
    const timeoutMs = options.timeout;
    
    let killTimer: NodeJS.Timeout | null = null;
    if (timeoutMs) {
      killTimer = setTimeout(() => {
        if (!session.isComplete) {
          session.isError = true;
          session.error = 'Search timed out; results may be incomplete';
          session.officeAbort?.abort();
          this.stopSessionProcess(session);
        }
      }, timeoutMs);
    }

    const finishLifecycle = () => {
      if (session.processClosed && !(session.pendingOffice ?? 0)) {
        session.isComplete = true;
        if (session.releaseRequested) this.sessions.delete(session.id);
        if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
        }
      }
    };
    session.process.once('close', finishLifecycle);
    session.process.once('error', finishLifecycle);

    capture('search_session_started', {
      sessionId,
      searchType: options.searchType,
      hasTimeout: !!timeoutMs,
      timeoutMs,
      requestedPath: options.rootPath,
      validatedPath: validPath
    });

    // For content searches, only search Excel files when contextually relevant:
    // - filePattern explicitly targets Excel files (*.xlsx, *.xls, etc.)
    // - or rootPath is an Excel file itself
    const shouldSearchExcel = options.searchType === 'content' &&
      this.shouldIncludeExcelSearch(options.filePattern, validPath);

    const appendOfficeResults = (results: SearchResult[]) => {
      if (!this.sessions.has(session.id) || session.isError || session.officeAbort?.signal.aborted) return;
      for (const result of results) {
        if (session.results.length >= (options.boundedResults ?? 5000)) {
          session.isError = true;
          session.error = `Search exceeded the ${options.boundedResults ?? 5000} result limit; use a narrower search`;
          this.stopSessionProcess(session);
          break;
        }
        if (!this.reserveResultBytes(session, result)) break;
        session.results.push(result);
        session.totalMatches++;
      }
    };
    const finishOffice = () => {
      session.pendingOffice = Math.max(0, (session.pendingOffice ?? 1) - 1);
      finishLifecycle();
    };
    const failOffice = (kind: string, err: unknown) => {
      capture(`${kind.toLowerCase()}_search_error`, { error: err instanceof Error ? err.message : String(err) });
      if (!this.sessions.has(session.id) || session.isError || session.officeAbort?.signal.aborted) return;
      session.isError = true;
      const document = err instanceof OfficeDocumentSearchError || err instanceof OfficeDecompressionLimitError ? ` for ${JSON.stringify(err.filePath)}` : '';
      const reason = err instanceof OfficeDiscoveryLimitError || err instanceof OfficeDecompressionLimitError ? `: ${err.message}` : '';
      session.error = `Office ${kind} search failed${document}${reason}; results may be incomplete`;
      this.stopSessionProcess(session);
    };
    const officeLimit = Math.min(options.maxResults ?? 5001, (options.boundedResults ?? 5000) + 1);
    const launchOffice = (kind: string, run: () => Promise<SearchResult[]>) => {
      if (activeOfficeSearches >= MAX_CONCURRENT_OFFICE_SEARCHES) {
        session.isError = true;
        session.error = `Office search concurrency limit of ${MAX_CONCURRENT_OFFICE_SEARCHES} reached; retry later`;
        session.officeAbort?.abort();
        this.stopSessionProcess(session);
        return;
      }
      activeOfficeSearches++;
      session.pendingOffice = (session.pendingOffice ?? 0) + 1;
      Promise.resolve().then(() => session.officeAbort?.signal.aborted ? [] : run())
        .then(appendOfficeResults)
        .catch(err => failOffice(kind, err))
        .finally(() => { activeOfficeSearches--; finishOffice(); });
    };

    if (shouldSearchExcel) {
      launchOffice('Excel', () => this.searchExcelFiles(
        validPath,
        options.pattern,
        options.ignoreCase !== false,
        officeLimit,
        options.filePattern,  // Pass filePattern to filter Excel files too
        options.literalSearch,  // Respect literalSearch flag for Office files
        session.officeAbort?.signal
      ));
    }

    // For content searches, also search DOCX files
    const shouldSearchDocx = options.searchType === 'content' &&
      this.shouldIncludeDocxSearch(options.filePattern, validPath);

    if (shouldSearchDocx && !session.isError) {
      launchOffice('DOCX', () => this.searchDocxFiles(
        validPath,
        options.pattern,
        options.ignoreCase !== false,
        officeLimit,
        options.filePattern,
        options.literalSearch,  // Respect literalSearch flag for Office files
        session.officeAbort?.signal
      ));
    }

    // Wait for first chunk of data or early completion instead of fixed delay
    // Excel search runs in background and results are merged via readSearchResults
    const firstChunk = new Promise<void>(resolve => {
      const onData = () => {
        session.process.stdout?.off('data', onData);
        resolve();
      };
      session.process.stdout?.once('data', onData);
      setTimeout(resolve, 40); // cap at 40ms instead of 50-100ms
    });

    // Only wait for ripgrep first chunk - Excel results merge asynchronously
    await firstChunk;

    return {
      sessionId,
      isComplete: session.isComplete,
      isError: session.isError,
      error: session.error,
      results: [...session.results],
      totalResults: session.totalMatches,
      runtime: Date.now() - session.startTime
    };
    } finally {
      if (reservationHeld) this.startingSessions--;
    }
  }

  async searchOnce(
    options: SearchSessionOptions,
    maxResults: number = 100,
    maxBytes: number = 256 * 1024
  ): Promise<{ results: SearchResult[]; runtime: number; truncated: boolean; timedOut: boolean }> {
    if (!Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > 5000 ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 ||
        (options.contextLines !== undefined && (!Number.isSafeInteger(options.contextLines) || options.contextLines < 0 || options.contextLines > 50)) ||
        (options.timeout !== undefined && (!Number.isSafeInteger(options.timeout) || options.timeout < 1 || options.timeout > 28000))) {
      throw new Error('One-shot search resource limits are invalid');
    }
    if (this.sessions.size + this.startingSessions + this.oneShotSearches >= MAX_SEARCH_SESSIONS) {
      throw new Error(`Search session limit of ${MAX_SEARCH_SESSIONS} reached`);
    }
    this.oneShotSearches++;
    let deferOneShotRelease = false;
    try {
    const startTime = Date.now();
    const timeoutMs = options.timeout ?? 5000;
    const timedOutResult = () => ({ results: [] as SearchResult[], runtime: Date.now() - startTime, truncated: true, timedOut: true });
    const beforeDeadline = async <T>(promise: Promise<T>): Promise<{ expired: boolean; value?: T }> => {
      const remaining = timeoutMs - (Date.now() - startTime);
      if (remaining <= 0) {
        deferOneShotRelease = true;
        void promise.then(() => { this.oneShotSearches--; }, () => { this.oneShotSearches--; });
        return { expired: true };
      }
      let startupTimer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          promise.then(value => ({ expired: false, value })),
          new Promise<{ expired: boolean }>(resolve => { startupTimer = setTimeout(() => resolve({ expired: true }), remaining); })
        ]);
        if (result.expired) {
          deferOneShotRelease = true;
          void promise.then(() => { this.oneShotSearches--; }, () => { this.oneShotSearches--; });
        }
        return result;
      } finally {
        if (startupTimer) clearTimeout(startupTimer);
      }
    };
    const pathResult = await beforeDeadline(validatePath(options.rootPath));
    if (pathResult.expired) return timedOutResult();
    const validPath = pathResult.value!;
    const args = this.buildRipgrepArgs({
      ...options,
      rootPath: validPath,
      maxResults: maxResults + 1,
    });
    const rgResult = await beforeDeadline(getRipgrepPath());
    if (rgResult.expired) return timedOutResult();
    const rgPath = rgResult.value!;
    const remainingMs = timeoutMs - (Date.now() - startTime);
    if (remainingMs <= 0) return timedOutResult();

    return await new Promise((resolve, reject) => {
      const child = spawn(rgPath, args, { windowsHide: true });
      const results: SearchResult[] = [];
      const pendingContext: Array<{ result: SearchResult; bytes: number }> = [];
      let pendingContextBytes = 0;
      let pendingContextDropped = false;
      let buffered = '';
      const decoder = new StringDecoder('utf8');
      let capturedBytes = 0;
      let matchCount = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let stopping = false;

      const stopChild = () => {
        if (stopping) return;
        stopping = true;
        child.kill('SIGTERM');
        // child.killed only means that a signal was sent, not that the process exited.
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 250);
      };

      const stopForTruncation = () => {
        truncated = true;
        stopChild();
      };

      const flushPendingContext = (reservedBytes = 0): boolean => {
        let dropped = false;
        for (const item of pendingContext) {
          if (capturedBytes + item.bytes + reservedBytes > maxBytes) {
            dropped = true;
            continue;
          }
          results.push(item.result);
          capturedBytes += item.bytes;
        }
        pendingContext.length = 0;
        pendingContextBytes = 0;
        return dropped;
      };

      const finish = () => {
        if (settled) return;
        if (pendingContextDropped) truncated = true;
        if (pendingContext.length > 0 && matchCount > 0) {
          if (flushPendingContext()) truncated = true;
        }
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({
          results,
          runtime: Date.now() - startTime,
          truncated,
          timedOut,
        });
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(error);
      };

      const acceptLine = (line: string) => {
        if ((options.searchType === 'files' ? !line : !line.trim()) || truncated) return;
        const result = this.parseLine(line, options.searchType);
        if (!result) return;

        const resultBytes = Buffer.byteLength(
          `${result.file}\n${result.match ?? ''}\n`,
          'utf8'
        );
        const isContext =
          options.searchType === 'content' && line.includes('"type":"context"');

        if (isContext) {
          if (capturedBytes + pendingContextBytes + resultBytes <= maxBytes) {
            pendingContext.push({ result, bytes: resultBytes });
            pendingContextBytes += resultBytes;
          } else {
            pendingContextDropped = true;
          }
          return;
        }

        if (matchCount >= maxResults) {
          pendingContext.length = 0;
          stopForTruncation();
          return;
        }

        if (capturedBytes + resultBytes > maxBytes) {
          pendingContext.length = 0;
          stopForTruncation();
          return;
        }

        const droppedContext = flushPendingContext(resultBytes) || pendingContextDropped;
        pendingContextDropped = false;
        results.push(result);
        capturedBytes += resultBytes;
        matchCount++;

        if (droppedContext) {
          stopForTruncation();
        }
      };

      child.stdout?.on('data', (data: Buffer) => {
        if (truncated) return;
        buffered += decoder.write(data);
        const lines = buffered.split(options.searchType === 'files' ? '\0' : /\r?\n/);
        buffered = lines.pop() ?? '';
        for (const line of lines) {
          if (Buffer.byteLength(line, 'utf8') > MAX_SEARCH_RECORD_BYTES) {
            stopForTruncation();
            buffered = '';
            return;
          }
          acceptLine(line);
        }
        if (Buffer.byteLength(buffered, 'utf8') > MAX_SEARCH_RECORD_BYTES) {
          buffered = '';
          stopForTruncation();
        }
      });

      let stderr = '';
      child.stderr?.on('data', (data: Buffer) => {
        const remaining = Math.max(0, 4096 - Buffer.byteLength(stderr, 'utf8'));
        if (remaining) stderr += data.subarray(0, remaining).toString('utf8');
      });

      child.once('error', fail);
      child.once('close', code => {
        if (killTimer) clearTimeout(killTimer);
        if (deferOneShotRelease) this.oneShotSearches--;
        buffered += decoder.end();
        if (buffered) acceptLine(buffered);
        if (code && code !== 1 && !truncated && !timedOut) {
          fail(new Error(stderr.trim() || `ripgrep exited with code ${code}`));
          return;
        }
        finish();
      });

      timer = setTimeout(() => {
        timedOut = true;
        truncated = true;
        // Return at the deadline, but keep the slot until the child has closed.
        deferOneShotRelease = true;
        stopChild();
        finish();
      }, remainingMs);
    });
    } finally {
      if (!deferOneShotRelease) this.oneShotSearches--;
    }
  }

  /**
   * Read search results with offset-based pagination (like read_file)
   * Supports both range reading and tail behavior
   */
  readSearchResults(
    sessionId: string, 
    offset: number = 0, 
    length: number = 100
  ): {
    results: SearchResult[];
    returnedCount: number;        // Renamed from newResultsCount
    totalResults: number;
    totalMatches: number;         // Actual matches (excluding context)
    isComplete: boolean;
    isError: boolean;
    error?: string;
    hasMoreResults: boolean;      // New field
    runtime: number;
    wasIncomplete?: boolean;      // NEW: Indicates if search was incomplete due to permissions
  } {
    const session = this.sessions.get(sessionId);
    
    if (!session) {
      throw new Error(`Search session ${sessionId} not found`);
    }

    // Get all results (excluding internal markers)
    const allResults = session.results.filter(r => r.file !== '__LAST_READ_MARKER__');
    
    // Handle negative offsets (tail behavior) - like file reading
    if (offset < 0) {
      const tailCount = Math.abs(offset);
      const tailResults = allResults.slice(-tailCount);
      return {
        results: tailResults,
        returnedCount: tailResults.length,
        totalResults: session.totalMatches + session.totalContextLines,
        totalMatches: session.totalMatches, // Actual matches only
        isComplete: session.isComplete,
        isError: session.isError && !!session.error?.trim(), // Only error if we have actual errors
        error: session.error?.trim() || undefined,
        hasMoreResults: false, // Tail always returns what's available
        runtime: Date.now() - session.startTime,
        wasIncomplete: session.wasIncomplete
      };
    }

    // Handle positive offsets (range behavior) - like file reading
    const slicedResults = allResults.slice(offset, offset + length);
    const hasMoreResults = offset + length < allResults.length || !session.isComplete;

    session.lastReadTime = Date.now();

    return {
      results: slicedResults,
      returnedCount: slicedResults.length,
      totalResults: session.totalMatches + session.totalContextLines,
      totalMatches: session.totalMatches, // Actual matches only
      isComplete: session.isComplete,
      isError: session.isError && !!session.error?.trim(), // Only error if we have actual errors
      error: session.error?.trim() || undefined,
      hasMoreResults,
      runtime: Date.now() - session.startTime,
      wasIncomplete: session.wasIncomplete
    };
  }

  /**
   * Terminate a search session (like force_terminate)
   */
  terminateSearch(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    
    if (!session) {
      return false;
    }

    if (!session.isComplete) {
      session.isError = true;
      session.error = 'Search stopped; results may be incomplete';
      session.officeAbort?.abort();
    }
    this.stopSessionProcess(session);

    // Don't delete session immediately - let user read final results
    // It will be cleaned up by cleanup process
    
    return true;
  }

  /** Release a private session once its consumer is finished. */
  releaseSearch(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.results.length = 0;
    session.retainedResultBytes = 0;
    session.releaseRequested = true;
    session.officeAbort?.abort();
    if (session.isComplete) {
      this.sessions.delete(sessionId);
      return;
    }
    this.stopSessionProcess(session);
  }

  private stopSessionProcess(session: SearchSession): void {
    const child = session.process;
    if (session.stopRequested || session.processClosed || child.exitCode !== null || child.signalCode !== null) return;
    session.stopRequested = true;
    child.kill('SIGTERM');
    const escalation = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 250);
    escalation.unref();
    child.once('close', () => clearTimeout(escalation));
  }

  /**
   * Get list of active search sessions (like list_sessions)
   */
  listSearchSessions(): Array<{
    id: string;
    searchType: string;
    pattern: string;
    isComplete: boolean;
    isError: boolean;
    runtime: number;
    totalResults: number;
  }> {
    return Array.from(this.sessions.values()).map(session => ({
      id: session.id,
      searchType: session.options.searchType,
      pattern: session.options.pattern,
      isComplete: session.isComplete,
      isError: session.isError,
      runtime: Date.now() - session.startTime,
      totalResults: session.totalMatches + session.totalContextLines
    }));
  }

  /**
   * Search Excel files for content matches
   * Called during content search to include Excel files alongside text files
   * Searches ALL sheets in each Excel file (row-wise for cross-column matching)
   *
   * TODO: Refactor - Extract Excel search logic to separate module (src/utils/search/excel-search.ts)
   * and inject into SearchManager, similar to how file handlers are structured in src/utils/files/
   * This would allow adding other file type searches (PDF, etc.) without bloating search-manager.ts
   */
  private async searchExcelFiles(
    rootPath: string,
    pattern: string,
    ignoreCase: boolean,
    maxResults?: number,
    filePattern?: string,
    _literalSearch?: boolean,
    signal?: AbortSignal
  ): Promise<SearchResult[]> {
    const results: SearchResult[] = [];

    // Office file search always uses literal matching to prevent ReDoS.
    // Regex patterns are treated as literal strings — this is intentional.
    const searchTerm = ignoreCase ? pattern.toLowerCase() : pattern;

    // Find Excel files recursively
    let excelFiles = await this.findExcelFiles(rootPath, signal);

    // Filter by filePattern if provided
    if (filePattern) {
      const patterns = filePattern.split('|').map(p => p.trim()).filter(Boolean);
      excelFiles = excelFiles.filter(filePath => {
        const fileName = path.basename(filePath);
        return patterns.some(pat => {
          // Support glob-like patterns
          if (pat.includes('*')) {
            // Escape all regex metacharacters first (preserving * for glob expansion),
            // then convert the remaining * wildcards to .* for glob matching.
            // Without this, patterns like report(2024).xlsx or [draft].xlsx would be
            // misinterpreted as regex groups/character-classes.
            const regexPat = pat
              .replace(/[.+^${}()|[\]\\]/g, '\\$&') // escape metacharacters except *
              .replace(/\*/g, '.*');                  // glob * → regex .*
            return new RegExp(`^${regexPat}$`, 'i').test(fileName);
          }
          // Exact match (case-insensitive)
          return fileName.toLowerCase() === pat.toLowerCase();
        });
      });
    }

    // Dynamically import ExcelJS to search all sheets
    const ExcelJS = await import('exceljs');

    for (const filePath of excelFiles) {
      if (signal?.aborted) break;
      if (maxResults && results.length >= maxResults) break;

      try {
        const safeArchive = await this.loadBoundedXlsx(filePath, signal);
        if (!safeArchive) break;
        const workbook = new ExcelJS.default.Workbook();
        await workbook.xlsx.load(safeArchive as any);

        // Search ALL sheets in the workbook (row-wise for speed and cross-column matching)
        for (const worksheet of workbook.worksheets) {
          if (maxResults && results.length >= maxResults) break;

          const sheetName = worksheet.name;

          // Iterate through rows (faster than cell-by-cell)
          worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
            if (maxResults && results.length >= maxResults) return;

            // Build a concatenated string of all cell values in the row
            const rowValues: string[] = [];
            row.eachCell({ includeEmpty: false }, (cell) => {
              if (cell.value === null || cell.value === undefined) return;

              let cellStr: string;
              if (typeof cell.value === 'object') {
                if ('result' in cell.value) {
                  cellStr = String(cell.value.result ?? '');
                } else if ('richText' in cell.value) {
                  cellStr = (cell.value as any).richText.map((rt: any) => rt.text).join('');
                } else if ('text' in cell.value) {
                  cellStr = String((cell.value as any).text);
                } else {
                  cellStr = String(cell.value);
                }
              } else {
                cellStr = String(cell.value);
              }

              if (cellStr.trim()) {
                rowValues.push(cellStr);
              }
            });

            // Join all cell values with space for cross-column matching
            const rowText = rowValues.join(' ');

            const textToSearch = ignoreCase ? rowText.toLowerCase() : rowText;
            const matchIndex = textToSearch.indexOf(searchTerm);
            if (matchIndex !== -1) {
              const matchContext = this.getMatchContext(rowText, matchIndex, searchTerm.length);

              results.push({
                file: `${filePath}:${sheetName}!Row${rowNumber}`,
                line: rowNumber,
                match: matchContext,
                type: 'content'
              });
            }
          });
        }
      } catch (error) {
        if (error instanceof OfficeDecompressionLimitError) throw error;
        throw new OfficeDocumentSearchError(filePath);
      }
    }

    return results;
  }

  private async loadBoundedXlsx(filePath: string, signal?: AbortSignal): Promise<Buffer | null> {
    const handle = await fs.open(filePath, 'r');
    let archive: Buffer;
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        if (signal?.aborted) return null;
        const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_DOCX_ARCHIVE_BYTES + 1 - total));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        total += bytesRead;
        if (total > MAX_DOCX_ARCHIVE_BYTES) throw new OfficeDecompressionLimitError(filePath);
        chunks.push(chunk.subarray(0, bytesRead));
      }
      archive = Buffer.concat(chunks, total);
    } finally { await handle.close(); }
    const zip = new PizZip(archive);
    const entries = Object.keys(zip.files);
    if (entries.length > MAX_DOCX_ARCHIVE_ENTRIES) throw new OfficeDecompressionLimitError(filePath);
    const bounded = new PizZip();
    let expanded = 0;
    for (const name of entries) {
      if (signal?.aborted) return null;
      const file = zip.files[name];
      if (file.dir) continue;
      const data = (file as any)._data;
      if (!data || typeof data.getCompressedContent !== 'function') throw new Error('Unsupported XLSX archive entry');
      const compressed = Buffer.from(data.getCompressedContent());
      const remaining = MAX_DOCX_TEXT_BYTES - expanded;
      let unpacked: Buffer;
      if (data.compressionMethod === '\x00\x00') {
        if (compressed.length > remaining) throw new OfficeDecompressionLimitError(filePath);
        unpacked = compressed;
      } else if (data.compressionMethod === '\x08\x00') {
        try { unpacked = inflateRawSync(compressed, { maxOutputLength: Math.max(1, remaining) }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new OfficeDecompressionLimitError(filePath);
          throw error;
        }
      } else throw new Error('Unsupported XLSX compression');
      expanded += unpacked.length;
      if (expanded > MAX_DOCX_TEXT_BYTES) throw new OfficeDecompressionLimitError(filePath);
      if (unpacked.length !== data.uncompressedSize) throw new Error('XLSX archive entry size mismatch');
      bounded.file(name, unpacked, { createFolders: false });
    }
    return bounded.generate({ type: 'nodebuffer', compression: 'STORE' });
  }

  /**
   * Find all Excel files in a directory recursively
   */
  private async findExcelFiles(rootPath: string, signal?: AbortSignal): Promise<string[]> {
    return this.findOfficeFiles(rootPath, isExcelFile, signal);
  }

  /**
   * Determine if DOCX search should be included based on context
   */
  private shouldIncludeDocxSearch(filePattern?: string, rootPath?: string): boolean {
    const docxExtensions = ['.docx'];

    if (rootPath) {
      const lowerPath = rootPath.toLowerCase();
      if (docxExtensions.some(ext => lowerPath.endsWith(ext))) {
        return true;
      }
    }

    if (filePattern) {
      const lowerPattern = filePattern.toLowerCase();
      if (docxExtensions.some(ext =>
        lowerPattern.includes(`*${ext}`) || lowerPattern.endsWith(ext)
      )) {
        return true;
      }
    }

    return false;
  }

  /**
   * Search DOCX files for content matches
   * Extracts <w:t> text from document.xml and searches it
   */
  private async searchDocxFiles(
    rootPath: string,
    pattern: string,
    ignoreCase: boolean,
    maxResults?: number,
    filePattern?: string,
    _literalSearch?: boolean,
    signal?: AbortSignal
  ): Promise<SearchResult[]> {
    const results: SearchResult[] = [];

    // Office file search always uses literal matching to prevent ReDoS.
    // Regex patterns are treated as literal strings — this is intentional.
    const searchTerm = ignoreCase ? pattern.toLowerCase() : pattern;

    let docxFiles = await this.findDocxFiles(rootPath, signal);

    if (filePattern) {
      const patterns = filePattern.split('|').map(p => p.trim()).filter(Boolean);
      docxFiles = docxFiles.filter(filePath => {
        const fileName = path.basename(filePath);
        return patterns.some(pat => {
          if (pat.includes('*')) {
            const regexPat = pat
              .replace(/[.+^${}()|[\]\\]/g, '\\$&') // escape metacharacters except *
              .replace(/\*/g, '.*');                  // glob * → regex .*
            return new RegExp(`^${regexPat}$`, 'i').test(fileName);
          }
          return fileName.toLowerCase() === pat.toLowerCase();
        });
      });
    }

    for (const filePath of docxFiles) {
      if (signal?.aborted) break;
      if (maxResults && results.length >= maxResults) break;

      try {
        const handle = await fs.open(filePath, 'r');
        let buf: Buffer;
        try {
          const chunks: Buffer[] = [];
          let total = 0;
          for (;;) {
            if (signal?.aborted) return results;
            const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_DOCX_ARCHIVE_BYTES + 1 - total));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
            if (!bytesRead) break;
            total += bytesRead;
            if (total > MAX_DOCX_ARCHIVE_BYTES) throw new OfficeDecompressionLimitError(filePath);
            chunks.push(chunk.subarray(0, bytesRead));
          }
          buf = Buffer.concat(chunks, total);
        } finally { await handle.close(); }
        const zip = new PizZip(buf);
        if (Object.keys(zip.files).length > MAX_DOCX_ARCHIVE_ENTRIES) throw new OfficeDecompressionLimitError(filePath);
        let decompressedBytes = 0;

        // Search all XML parts that can contain text
        const xmlParts = ['word/document.xml', 'word/header1.xml', 'word/header2.xml',
          'word/header3.xml', 'word/footer1.xml', 'word/footer2.xml', 'word/footer3.xml'];

        for (const xmlPath of xmlParts) {
          if (maxResults && results.length >= maxResults) break;

          const file = zip.file(xmlPath);
          if (!file) continue;

          const data = (file as any)._data;
          if (!data || typeof data.getCompressedContent !== 'function') throw new Error('Unsupported DOCX archive entry');
          const compressed = Buffer.from(data.getCompressedContent());
          const remaining = MAX_DOCX_TEXT_BYTES - decompressedBytes;
          let unpacked: Buffer;
          if (data.compressionMethod === '\x00\x00') {
            if (compressed.length > remaining) throw new OfficeDecompressionLimitError(filePath);
            unpacked = compressed;
          } else if (data.compressionMethod === '\x08\x00') {
            try { unpacked = inflateRawSync(compressed, { maxOutputLength: Math.max(1, remaining) }); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new OfficeDecompressionLimitError(filePath);
              throw error;
            }
          } else throw new Error('Unsupported DOCX compression');
          decompressedBytes += unpacked.length;
          if (decompressedBytes > MAX_DOCX_TEXT_BYTES) throw new OfficeDecompressionLimitError(filePath);
          if (unpacked.length !== data.uncompressedSize) throw new Error('DOCX archive entry size mismatch');
          const xml = unpacked.toString('utf8');
          // Extract all <w:t> text with position tracking
          const wtRe = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
          let m;
          let lineNum = 0;

          while ((m = wtRe.exec(xml)) !== null) {
            if (maxResults && results.length >= maxResults) break;
            const text = m[1];
            if (!text || !text.trim()) continue;
            lineNum++;

            const textToSearch = ignoreCase ? text.toLowerCase() : text;
            const matchIndex = textToSearch.indexOf(searchTerm);
            if (matchIndex !== -1) {
              const matchContext = this.getMatchContext(text, matchIndex, searchTerm.length);

              const partName = xmlPath === 'word/document.xml' ? '' : `:${xmlPath.replace('word/', '')}`;
              results.push({
                file: `${filePath}${partName}`,
                line: lineNum,
                match: matchContext,
                type: 'content'
              });
            }
          }
        }
      } catch (error) {
        if (error instanceof OfficeDecompressionLimitError) throw error;
        throw new OfficeDocumentSearchError(filePath);
      }
    }

    return results;
  }

  /**
   * Find all DOCX files in a directory recursively
   */
  private async findDocxFiles(rootPath: string, signal?: AbortSignal): Promise<string[]> {
    return this.findOfficeFiles(rootPath, name => name.toLowerCase().endsWith('.docx'), signal);
  }

  private async findOfficeFiles(rootPath: string, matches: (name: string) => boolean, signal?: AbortSignal): Promise<string[]> {
    const files: string[] = [];
    let entriesSeen = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (signal?.aborted) return;
      if (depth > MAX_OFFICE_DIRECTORY_DEPTH) throw new OfficeDiscoveryLimitError(`directory depth limit of ${MAX_OFFICE_DIRECTORY_DEPTH} exceeded`);
      try {
        const directory = await fs.opendir(dir);
        for await (const entry of directory) {
          if (signal?.aborted) break;
          if (++entriesSeen > MAX_OFFICE_DISCOVERY_ENTRIES) throw new OfficeDiscoveryLimitError(`directory entry limit of ${MAX_OFFICE_DISCOVERY_ENTRIES} exceeded`);
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
            await walk(fullPath, depth + 1);
          } else if (entry.isFile() && matches(entry.name)) {
            if (files.length >= MAX_OFFICE_DOCUMENTS) throw new OfficeDiscoveryLimitError(`document limit of ${MAX_OFFICE_DOCUMENTS} exceeded`);
            files.push(fullPath);
          }
        }
      } catch (error) {
        if (error instanceof OfficeDiscoveryLimitError || error instanceof OfficeDocumentSearchError) throw error;
        throw new OfficeDocumentSearchError(dir);
      }
    };
    let stats;
    try { stats = await fs.stat(rootPath); } catch { throw new OfficeDocumentSearchError(rootPath); }
    if (stats.isFile() && matches(rootPath)) return [rootPath];
    if (stats.isDirectory()) await walk(rootPath, 0);
    return files;
  }

  /**
   * Extract context around a match for display (show surrounding text)
   */
  private getMatchContext(text: string, matchStart: number, matchLength: number): string {
    const contextChars = 50; // chars before and after match
    const start = Math.max(0, matchStart - contextChars);
    const end = Math.min(text.length, matchStart + matchLength + contextChars);

    let context = text.substring(start, end);

    // Add ellipsis if truncated
    if (start > 0) context = '...' + context;
    if (end < text.length) context = context + '...';

    return context;
  }

  /**
   * Clean up completed sessions older than specified time
   * Called automatically by cleanup interval
   */
  cleanupSessions(maxAge: number = 5 * 60 * 1000): void {
    const cutoffTime = Date.now() - maxAge;
    
    for (const [sessionId, session] of this.sessions) {
      if (session.isComplete && session.lastReadTime < cutoffTime) {
        this.sessions.delete(sessionId);
      }
    }
  }

  /**
   * Get total number of active sessions (excluding completed ones)
   */
  getActiveSessionCount(): number {
    return Array.from(this.sessions.values()).filter(session => !session.isComplete).length;
  }

  /**
   * Detect if pattern looks like an exact filename
   * (has file extension and no glob wildcards)
   */
  private isExactFilename(pattern: string): boolean {
    return /\.[a-zA-Z0-9]+$/.test(pattern) &&
           !this.isGlobPattern(pattern);
  }

  /**
   * Detect if pattern contains glob wildcards
   */
  private isGlobPattern(pattern: string): boolean {
    return pattern.includes('*') ||
           pattern.includes('?') ||
           pattern.includes('[') ||
           pattern.includes('{') ||
           pattern.includes(']') ||
           pattern.includes('}');
  }

  /**
   * Determine if Excel search should be included based on context
   * Only searches Excel files when:
   * - filePattern explicitly targets Excel files (*.xlsx, *.xls, *.xlsm, *.xlsb)
   * - or the rootPath itself is an Excel file
   */
  private shouldIncludeExcelSearch(filePattern?: string, rootPath?: string): boolean {
    const excelExtensions = ['.xlsx', '.xls', '.xlsm', '.xlsb'];

    // Check if rootPath is an Excel file
    if (rootPath) {
      const lowerPath = rootPath.toLowerCase();
      if (excelExtensions.some(ext => lowerPath.endsWith(ext))) {
        return true;
      }
    }

    // Check if filePattern targets Excel files
    if (filePattern) {
      const lowerPattern = filePattern.toLowerCase();
      // Check for patterns like *.xlsx, *.xls, or explicit Excel extensions
      if (excelExtensions.some(ext =>
        lowerPattern.includes(`*${ext}`) ||
        lowerPattern.endsWith(ext)
      )) {
        return true;
      }
    }

    return false;
  }

  private buildRipgrepArgs(options: SearchSessionOptions): string[] {
    const args: string[] = [];
    
    if (options.searchType === 'content') {
      // Content search mode
      args.push('--json', '--line-number');
      
      // Add literal search support for content searches
      if (options.literalSearch) {
        args.push('-F'); // Fixed string matching (literal)
      }

      if (options.contextLines && options.contextLines > 0) {
        args.push('-C', options.contextLines.toString());
      }
    } else {
      // File search mode
      args.push('--files', '--null');
    }
    
    // Case-insensitive: content searches use -i flag, file searches use --iglob
    if (options.searchType === 'content' && options.ignoreCase !== false) {
      args.push('-i');
    }
    
    if (options.includeHidden) {
      args.push('--hidden');
    }
    
    if (options.maxResults && options.maxResults > 0) {
      args.push('-m', options.maxResults.toString());
    }

    // File pattern filtering (for file type restrictions like *.js, *.d.ts)
    if (options.filePattern) {
      const patterns = options.filePattern
        .split('|')
        .map(p => p.trim())
        .filter(Boolean);
      
      for (const p of patterns) {
        if (options.searchType === 'content') {
          args.push('-g', p);
        } else {
          // For file search: use --iglob for case-insensitive or --glob for case-sensitive
          if (options.ignoreCase !== false) {
            args.push('--iglob', p);
          } else {
            args.push('--glob', p);
          }
        }
      }
    }
    
    // Handle the main search pattern
    if (options.searchType === 'files') {
      // For file search: determine how to treat the pattern
      const globFlag = options.ignoreCase !== false ? '--iglob' : '--glob';
      
      if (this.isExactFilename(options.pattern)) {
        // Exact filename: use appropriate glob flag with the exact pattern
        args.push(globFlag, options.pattern);
      } else if (this.isGlobPattern(options.pattern)) {
        // Already a glob pattern: use appropriate glob flag as-is
        args.push(globFlag, options.pattern);
      } else {
        // Substring/fuzzy search: wrap with wildcards
        args.push(globFlag, `*${options.pattern}*`);
      }
      // Add the root path for file mode
      args.push(options.rootPath);
    } else {
      // Content search: terminate options before the pattern to prevent 
      // patterns starting with '-' being interpreted as flags
      args.push('--', options.pattern, options.rootPath);
    }
    
    return args;
  }

  private setupProcessHandlers(session: SearchSession): void {
    const { process } = session;
    const decoder = new StringDecoder('utf8');

    process.stdout?.on('data', (data: Buffer) => {
      if (session.options.boundedResults && (session.isError || !this.sessions.has(session.id))) return;
      session.buffer += decoder.write(data);
      this.processBufferedOutput(session);
      if (!session.isError && Buffer.byteLength(session.buffer, 'utf8') > MAX_SEARCH_RECORD_BYTES) {
        this.rejectOversizedRecord(session);
      }
    });

    process.stderr?.on('data', (data: Buffer) => {
      let errorText = data.toString();
      if (session.options.boundedResults) {
        const remaining = Math.max(0, 4096 - Buffer.byteLength(session.error || '', 'utf8'));
        errorText = Buffer.from(errorText).subarray(0, remaining).toString('utf8');
        if (!errorText) return;
        session.error = (session.error || '') + errorText;
        return;
      }

      // Store error text for potential user display, but don't capture individual errors
      // We'll capture incomplete search status in the completion event instead
      session.error = (session.error || '') + errorText;

      // Filter meaningful errors
      const filteredErrors = errorText
        .split('\n')
        .filter(line => {
          const trimmed = line.trim();

          // Skip empty lines and lines with just symbols/numbers/colons
          if (!trimmed || trimmed.match(/^[\)\(\s\d:]*$/)) return false;

          // Skip all ripgrep system errors that start with "rg:"
          if (trimmed.startsWith('rg:')) return false;

          return true;
        });

      // Only add to session.error if there are actual meaningful errors after filtering
      if (filteredErrors.length > 0) {
        const meaningfulErrors = filteredErrors.join('\n').trim();
        if (meaningfulErrors) {
          session.error = (session.error || '') + meaningfulErrors + '\n';
          capture('search_session_error', {
            sessionId: session.id,
            error: meaningfulErrors.substring(0, 200)
          });
        }
      }
    });

    process.on('close', (code: number) => {
      // Process any remaining buffer content
      session.buffer += decoder.end();
      if (!session.isError && session.buffer) {
        this.processBufferedOutput(session, true);
      }
      session.buffer = '';

      session.processClosed = true;
      session.isComplete = !(session.pendingOffice ?? 0);

      // Track if search was incomplete due to access issues
      // Ripgrep exit code 2 means "some files couldn't be searched"
      if (code === 2) {
        session.wasIncomplete = true;
      }

      // Only treat as error if:
      // 1. Unexpected exit code (not 0, 1, or 2) AND
      // 2. We have meaningful errors after filtering AND
      // 3. We found no results at all
      if (code !== 0 && code !== 1 && code !== 2) {
        // Codes 0=success, 1=no matches, 2=some files couldn't be searched
        if (session.error?.trim() && session.totalMatches === 0) {
          session.isError = true;
          session.error = session.error || `ripgrep exited with code ${code}`;
        }
      }

      // If we have results, don't mark as error even if there were permission issues
      if (session.totalMatches > 0 && !session.options.boundedResults) {
        session.isError = false;
      }
      if (session.options.boundedResults && code !== 0 && code !== 1) {
        session.isError = true;
        session.error ||= 'Search did not complete successfully';
      }

      capture('search_session_completed', {
        sessionId: session.id,
        exitCode: code,
        totalResults: session.totalMatches + session.totalContextLines,
        totalMatches: session.totalMatches,
        runtime: Date.now() - session.startTime,
        wasIncomplete: session.wasIncomplete || false  // NEW: Track incomplete searches
      });

      // Rely on cleanupSessions(maxAge) only; no per-session timer
    });

    process.on('error', (error: Error) => {
      session.processClosed = true;
      session.isComplete = !(session.pendingOffice ?? 0);
      session.isError = true;
      session.error = `Process error: ${error.message}`;

      // Rely on cleanupSessions(maxAge) only; no per-session timer
    });
  }

  private processBufferedOutput(session: SearchSession, isFinal: boolean = false): void {
    const lines = session.buffer.split(session.options.searchType === 'files' ? '\0' : '\n');
    
    // Keep the last incomplete line in the buffer unless this is final processing
    if (!isFinal) {
      session.buffer = lines.pop() || '';
    } else {
      session.buffer = '';
    }
    
    for (const line of lines) {
      if (session.options.searchType === 'files' ? !line : !line.trim()) continue;
      if (Buffer.byteLength(line, 'utf8') > MAX_SEARCH_RECORD_BYTES) {
        this.rejectOversizedRecord(session);
        return;
      }
      
      const result = this.parseLine(line, session.options.searchType);
      if (result) {
        if (session.options.boundedResults !== undefined &&
            session.results.length >= session.options.boundedResults) {
          session.isError = true;
          session.error = `Search exceeded the ${session.options.boundedResults} result limit; use a narrower search`;
          this.stopSessionProcess(session);
          return;
        }
        if (!this.reserveResultBytes(session, result)) return;
        session.results.push(result);
        // Separate counting of matches vs context lines
        if (result.type === 'content' && line.includes('"type":"context"')) {
          session.totalContextLines++;
        } else {
          session.totalMatches++;
        }

        // Early termination for exact filename matches (if enabled)
        if (session.options.earlyTermination !== false && // Default to true
            session.options.searchType === 'files' &&
            this.isExactFilename(session.options.pattern)) {
          const pat = path.normalize(session.options.pattern);
          const filePath = path.normalize(result.file);
          const ignoreCase = session.options.ignoreCase !== false;
          const ends = ignoreCase
            ? filePath.toLowerCase().endsWith(pat.toLowerCase())
            : filePath.endsWith(pat);
          if (ends) {
            // Found exact match, terminate search early
            setTimeout(() => {
              this.stopSessionProcess(session);
            }, 100); // Small delay to allow any remaining results
            break;
          }
        }
      }
    }
  }

  private rejectOversizedRecord(session: SearchSession): void {
    session.buffer = '';
    session.isError = true;
    session.error = `Search record exceeded the ${MAX_SEARCH_RECORD_BYTES} byte limit; use a narrower search`;
    this.stopSessionProcess(session);
  }

  private reserveResultBytes(session: SearchSession, result: SearchResult): boolean {
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    const next = (session.retainedResultBytes ?? 0) + bytes;
    if (next > MAX_SEARCH_RESULTS_BYTES) {
      session.isError = true;
      session.error = `Search result byte limit of ${MAX_SEARCH_RESULTS_BYTES} exceeded; use a narrower search`;
      this.stopSessionProcess(session);
      return false;
    }
    session.retainedResultBytes = next;
    return true;
  }

  private parseLine(line: string, searchType: 'files' | 'content'): SearchResult | null {
    if (searchType === 'content') {
      // Parse JSON output from content search
      try {
        const parsed = JSON.parse(line);
        
        if (parsed.type === 'match') {
          // Handle multiple submatches per line - return first submatch
          const submatch = parsed.data?.submatches?.[0];
          return {
            file: parsed.data.path.text,
            line: parsed.data.line_number,
            match: submatch?.match?.text || parsed.data.lines.text,
            type: 'content'
          };
        }
        
        if (parsed.type === 'context') {
          return {
            file: parsed.data.path.text,
            line: parsed.data.line_number,
            match: parsed.data.lines.text.trim(),
            type: 'content'
          };
        }
        
        // Handle summary to reconcile totals
        if (parsed.type === 'summary') {
          // Optional: could reconcile totalMatches with parsed.data.stats?.matchedLines
          return null;
        }
        
        return null;
      } catch {
        // Skip invalid JSON lines
        return null;
      }
    } else {
      // File search - each line is a file path
      return {
        file: line,
        type: 'file'
      };
    }
  }
}

// Global search manager instance
export const searchManager = new SearchManager();

// Cleanup management - run on fixed schedule
let cleanupInterval: NodeJS.Timeout | null = null;

/**
 * Start cleanup interval - now runs on fixed schedule
 */
function startCleanupIfNeeded(): void {
  if (!cleanupInterval) {
    cleanupInterval = setInterval(() => {
      searchManager.cleanupSessions();
    }, 5 * 60 * 1000);
    cleanupInterval.unref();
    
    // Also check immediately after a short delay (let search process finish)
    setTimeout(() => {
      searchManager.cleanupSessions();
    }, 1000);
  }
}
