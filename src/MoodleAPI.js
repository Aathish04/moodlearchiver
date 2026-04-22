import JSZip from "jszip";
import { saveAs } from 'file-saver';

const DOWNLOAD_ZIP_OPTIONS = {
  type: "blob",
  streamFiles: true,
  compression: "STORE"
};

const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_STORE_METHOD = 0;
const ZIP_32_LIMIT = 0xffffffff;
const ZIP_MIME_TYPE = "application/zip";
const RETRY_DELAY_MS = 650;

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  }
  return crc >>> 0;
});

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function encodeUtf8(value) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value);
  }

  const encoded = unescape(encodeURIComponent(value));
  return Uint8Array.from(encoded, character => character.charCodeAt(0));
}

function updateCrc32(crc, bytes) {
  let nextCrc = crc;
  for (let index = 0; index < bytes.length; index++) {
    nextCrc = CRC_TABLE[(nextCrc ^ bytes[index]) & 0xff] ^ (nextCrc >>> 8);
  }
  return nextCrc;
}

function finishCrc32(crc) {
  return (crc ^ -1) >>> 0;
}

function getDosDateParts(date) {
  const safeYear = Math.max(1980, date.getFullYear());
  return {
    date: ((safeYear - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  };
}

function createByteWriter(size) {
  const buffer = new ArrayBuffer(size);
  return {
    bytes: new Uint8Array(buffer),
    view: new DataView(buffer),
    offset: 0
  };
}

function putUint16(writer, value) {
  writer.view.setUint16(writer.offset, value, true);
  writer.offset += 2;
}

function putUint32(writer, value) {
  if (value > ZIP_32_LIMIT) {
    throw new Error("This archive is larger than the browser streaming ZIP writer can safely save.");
  }
  writer.view.setUint32(writer.offset, value >>> 0, true);
  writer.offset += 4;
}

function putBytes(writer, bytes) {
  writer.bytes.set(bytes, writer.offset);
  writer.offset += bytes.length;
}

function makeLocalHeader(pathBytes, dosParts) {
  const writer = createByteWriter(30 + pathBytes.length);
  putUint32(writer, 0x04034b50);
  putUint16(writer, 20);
  putUint16(writer, ZIP_FLAG_DATA_DESCRIPTOR | ZIP_FLAG_UTF8);
  putUint16(writer, ZIP_STORE_METHOD);
  putUint16(writer, dosParts.time);
  putUint16(writer, dosParts.date);
  putUint32(writer, 0);
  putUint32(writer, 0);
  putUint32(writer, 0);
  putUint16(writer, pathBytes.length);
  putUint16(writer, 0);
  putBytes(writer, pathBytes);
  return writer.bytes;
}

function makeDataDescriptor(crc, size) {
  const writer = createByteWriter(16);
  putUint32(writer, 0x08074b50);
  putUint32(writer, crc);
  putUint32(writer, size);
  putUint32(writer, size);
  return writer.bytes;
}

function makeCentralDirectoryHeader(entry) {
  const writer = createByteWriter(46 + entry.pathBytes.length);
  putUint32(writer, 0x02014b50);
  putUint16(writer, 20);
  putUint16(writer, 20);
  putUint16(writer, ZIP_FLAG_DATA_DESCRIPTOR | ZIP_FLAG_UTF8);
  putUint16(writer, ZIP_STORE_METHOD);
  putUint16(writer, entry.dosParts.time);
  putUint16(writer, entry.dosParts.date);
  putUint32(writer, entry.crc);
  putUint32(writer, entry.size);
  putUint32(writer, entry.size);
  putUint16(writer, entry.pathBytes.length);
  putUint16(writer, 0);
  putUint16(writer, 0);
  putUint16(writer, 0);
  putUint16(writer, 0);
  putUint32(writer, 0);
  putUint32(writer, entry.offset);
  putBytes(writer, entry.pathBytes);
  return writer.bytes;
}

function makeEndOfCentralDirectory(entryCount, centralDirectorySize, centralDirectoryOffset) {
  const writer = createByteWriter(22);
  putUint32(writer, 0x06054b50);
  putUint16(writer, 0);
  putUint16(writer, 0);
  putUint16(writer, entryCount);
  putUint16(writer, entryCount);
  putUint32(writer, centralDirectorySize);
  putUint32(writer, centralDirectoryOffset);
  putUint16(writer, 0);
  return writer.bytes;
}

export class MoodleClient {
  headersList = {
    "Accept": "*/*",
  }
  constructor(username, backend) {
    this.username = username;
    this.userid = null;
    this.token = null;
    this.backend = backend.replace(/\/+$/g, '');
    this.files = {};
    this.downloadProgress = 0;
  }

  makeStringPathSafe(string) {
    return String(string || "untitled")
      .replace(/[\\/]/g, "and")
      .replace(/&amp;/g, "&")
      .replace(/[<>:"|?*]/g, "-")
      .trim() || "untitled";
  }

  makeTimestampedFilename(filename, timestamp) {
    const safeFilename = this.makeStringPathSafe(filename || "file");
    const extensionIndex = safeFilename.lastIndexOf(".");

    if (extensionIndex > 0) {
      return `${safeFilename.slice(0, extensionIndex)}_${timestamp}${safeFilename.slice(extensionIndex)}`;
    }

    return `${safeFilename}_${timestamp}`;
  }

  makeZipEntryPath(filepath, filename) {
    const normalizedPath = `${filepath || ""}${filename || "file"}`.replace(/^\/+/, "");
    return normalizedPath || "file";
  }

  countFiles(files = this.files) {
    let totalFiles = 0;
    for (let course in files) {
      totalFiles += this.countCourseFiles(course, files);
    }
    return totalFiles;
  }

  countCourseFiles(course, files = this.files) {
    let totalFiles = 0;
    for (let section in files[course]) {
      totalFiles += files[course][section].length;
    }
    return totalFiles;
  }

  getFileEntries(files = this.files, courseName = null) {
    const entries = [];
    const courseNames = courseName ? [courseName] : Object.keys(files);

    for (let course of courseNames) {
      if (!files[course]) {
        continue;
      }

      for (let section in files[course]) {
        for (let module of files[course][section]) {
          entries.push({ course, section, module });
        }
      }
    }

    return entries;
  }

  makeArchiveEntryPath(entry) {
    return [
      this.makeStringPathSafe(entry.course),
      this.makeStringPathSafe(entry.section),
      this.makeZipEntryPath(entry.module["filepath"], entry.module["filename"])
    ].join("/").replace(/\/+/g, "/");
  }

  canUseStreamingZip() {
    return typeof window !== "undefined"
      && typeof window.showSaveFilePicker === "function"
      && Boolean(window.isSecureContext)
      && typeof WritableStream !== "undefined";
  }

  async waitForQueue(queueControl) {
    if (queueControl?.throwIfCancelled) {
      queueControl.throwIfCancelled();
    }

    if (queueControl?.waitIfPaused) {
      await queueControl.waitIfPaused();
    }

    if (queueControl?.throwIfCancelled) {
      queueControl.throwIfCancelled();
    }
  }

  emitProgress(onProgress, progress) {
    const percent = Number.isFinite(progress.percent) ? progress.percent : this.downloadProgress;
    const normalizedProgress = {
      ...progress,
      percent: Math.max(0, Math.min(100, percent))
    };

    this.downloadProgress = normalizedProgress.percent;

    if (typeof onProgress === "function") {
      onProgress(normalizedProgress);
    }
  }
  async getToken(password) {
    let bodyContent = new MoodleFormData();
    bodyContent.append("username", this.username);
    bodyContent.append("password", password);
    bodyContent.append("service", "moodle_mobile_app");
    let response = await fetch(
      `${this.backend}/login/token.php`,
      { method: "POST", body: bodyContent, headers: this.headersList }
    );
    let data = await response.json();
    if ("token" in data) {
      this.token = data["token"];
      return data["token"];
    }
    else if ("error" in data) {
      throw new Error(data["errorcode"])
    }
  }

  async getUserID() {
    if (this.token === null) {
      throw new Error("token not recieved yet");
    }
    if (this.userid === null) {
      let bodyContent = new MoodleFormData();
      bodyContent.append("wstoken", this.token);
      bodyContent.append("wsfunction", "core_webservice_get_site_info");

      let response = await fetch(`${this.backend}/webservice/rest/server.php`, {
        method: "POST",
        body: bodyContent,
        headers: this.headersList
      });

      let data = await response.json();
      if ("errorcode" in data) {
        throw new MoodleError(data)
      }
      this.userid = data["userid"]
      return this.userid;
    }
    else {
      return this.userid
    }
  }

  async getUserCourses() {
    if (this.token === null) {
      throw new Error("token not recieved yet");
    }
    if (this.userid === null) {
      throw new Error("userID not receieved yet")
    }

    let bodyContent = new MoodleFormData();
    bodyContent.append("wstoken", this.token);
    bodyContent.append("wsfunction", "core_enrol_get_users_courses");
    bodyContent.append("userid", this.userid);

    let response = await fetch(`${this.backend}/webservice/rest/server.php`, {
      method: "POST",
      body: bodyContent,
      headers: this.headersList
    });

    let data = await response.json();
    if ("errorcode" in data) {
      throw new MoodleError(data)
    }
    var courses = []
    for (let courseinfo of data) {
      courses.push({ 
        "id": courseinfo["id"], 
        "shortname": courseinfo["shortname"],
        "fullname": courseinfo["fullname"] || courseinfo["shortname"],
        "displayname": this.formatCourseDisplayName(courseinfo)
      })
    }
    return courses;
  }

  formatCourseDisplayName(courseinfo) {
    const shortname = courseinfo["shortname"];
    const fullname = courseinfo["fullname"] || shortname;
    
    // Extract components from shortname (e.g., UCS2502-MPLab-B-2025)
    const parts = shortname.split('-');
    if (parts.length >= 3) {
      const courseCode = parts[0];
      const section = parts[2];
      const year = parts[3] || '';
      
      return `${courseCode} - ${fullname} - Section ${section}${year ? ' - ' + year : ''}`;
    }
    
    return `${shortname} - ${fullname}`;
  }

  async getUserAssignments(courses) {
    if (this.token === null) {
      throw new Error("token not recieved yet");
    }
    let bodyContent = new MoodleFormData();
    bodyContent.append("wstoken", this.token);
    bodyContent.append("wsfunction", "mod_assign_get_assignments");
    for (let [index, course] of courses.entries()) {
      bodyContent.append(`courseids[${index}]`, course["id"]);
    }
    let response = await fetch(`${this.backend}/webservice/rest/server.php`, {
      method: "POST",
      body: bodyContent,
      headers: this.headersList
    });
    let data = await response.json();
    if ("errorcode" in data) {
      throw new MoodleError(data)
    }
    let assignments = [];
    assignments = data["courses"].map(course => course["assignments"]);
    assignments = assignments.flat();
    return assignments;
  }

  async getAssignmentDetailsAndSubmissionFiles(instanceid) {
    if (this.token === null) {
      throw new Error("token not recieved yet");
    }
    let bodyContent = new MoodleFormData();
    let details = [];
    bodyContent.append("wstoken", this.token);
    bodyContent.append("wsfunction", "mod_assign_get_submission_status");
    bodyContent.append("assignid", instanceid);
    let response = await fetch(`${this.backend}/webservice/rest/server.php`, {
      method: "POST",
      body: bodyContent,
      headers: this.headersList
    });
    let data = await response.json();
    if ("errorcode" in data) {
      throw new MoodleError(data)
    }

    if ("lastattempt" in data) {
      if ("submission" in data["lastattempt"]) {
        let submission = data["lastattempt"]["submission"];
        for (let plugin of submission["plugins"]) {
          if (plugin["type"] === "file") {
            for (let filearea of plugin["fileareas"]) {
              if (filearea["area"] === "submission_files") {
                details.push(...filearea["files"])
              }
            }
          }
        }
      }
    }
    if ("assignmentdata" in data) {
      let assignmentdata = data["assignmentdata"];
      if ("attachments" in assignmentdata) {
        if ("intro" in assignmentdata["attachments"]) {
          details.push(...assignmentdata["attachments"]["intro"]);
        }
      }
    }
    return details;
  }
  async getFilesForDownload(courses, onProgress) {
    if (this.token === null) {
      throw new Error("token not recieved yet");
    }
    if (!Array.isArray(courses) || courses.length === 0) {
      throw new Error("Select at least one valid Moodle course before downloading.");
    }

    this.emitProgress(onProgress, {
      stage: "catalog",
      title: "Reading Moodle",
      detail: "Finding downloadable files and folders",
      current: 0,
      total: courses.length,
      fileCount: 0,
      percent: 2
    });

    let cur_user_assignments = await this.getUserAssignments(courses);
    this.files = {};
    let scannedCourses = 0;
    let discoveredFiles = 0;

    for (let course of courses) {
      this.files[course["shortname"]] = {};
      this.emitProgress(onProgress, {
        stage: "catalog",
        title: "Reading Moodle",
        detail: `Scanning ${course["shortname"]}`,
        current: scannedCourses + 1,
        total: courses.length,
        fileCount: discoveredFiles,
        percent: 2 + (scannedCourses / courses.length) * 18
      });

      let bodyContent = new MoodleFormData();
      bodyContent.append("wstoken", this.token);
      bodyContent.append("wsfunction", "core_course_get_contents");
      bodyContent.append("courseid", course["id"]);
      let response = await fetch(`${this.backend}/webservice/rest/server.php`, {
        method: "POST",
        body: bodyContent,
        headers: this.headersList
      });
      let data = await response.json();
      if ("errorcode" in data) {
        throw new MoodleError(data)
      }

      for (let section of data) {
        let sectionname = this.makeStringPathSafe(section["name"])
        this.files[course["shortname"]][sectionname] = []
        for (let module of section["modules"]) {
          if ("modplural" in module) {
            if (["Files", "Folders"].includes(module["modplural"])) {

              if (module["contents"] === undefined) {
                console.log(`No contents available for ${module["name"]} under ${course["shortname"]} - ${sectionname}. Skipping.`);
                continue
              }

              for (let content of module["contents"]) {
                if (content["type"] === "file") {
                  this.files[course["shortname"]][sectionname].push(
                    {
                      "fileurl": content["fileurl"],
                      "filename": this.makeTimestampedFilename(content["filename"], content["timemodified"]),
                      // We do the following so that in the event that the faculty uploaded a folder as the module,
                      // all the files inside the folder are properly wrapped up in said folder
                      // We accomplish this by prepending the filepath of the file with the name
                      // of the folder. By default the filepath is '/', so when we prepend,
                      // the path becomes 'foldername/' and the file is saved at
                      // "foldername/filename.filextension" instead of at "/filename.filextension"
                      "filepath": module["modplural"] === "Folders" ? this.makeStringPathSafe(module["name"]) + content["filepath"] : content["filepath"],
                      "timestamp": content["timemodified"],
                      "sourceType": "resource",
                      "moduleName": module["name"]
                    }
                  )
                  discoveredFiles++;
                }
              }
            }
            else if (module["modplural"] === "Assignments") {
              try {
                let detailsandubmissionfiles = await this.getAssignmentDetailsAndSubmissionFiles(module["instance"])
                for (let dOrSubfile of detailsandubmissionfiles) {
                  this.files[course["shortname"]][sectionname].push({
                    "fileurl": dOrSubfile["fileurl"],
                    "filename": this.makeTimestampedFilename(dOrSubfile["filename"], dOrSubfile["timemodified"]),
                    "filepath": this.makeStringPathSafe(module["name"]) + dOrSubfile["filepath"],
                    "timestamp": dOrSubfile["timemodified"],
                    "sourceType": "assignment",
                    "moduleName": module["name"]
                  })
                  discoveredFiles++;
                }
                // In case their version of moodle doesn't return assignment intro information along with submission info:
                let cur_assignment = cur_user_assignments.find(assignment => assignment["id"] === module["instance"])
                if (cur_assignment && "introattachments" in cur_assignment) {
                  for (let attachment of cur_assignment["introattachments"]) {
                    if (this.files[course["shortname"]][sectionname].find(filedata => filedata["fileurl"] === attachment["fileurl"]) === undefined) {
                      this.files[course["shortname"]][sectionname].push({
                        "fileurl": attachment["fileurl"],
                        "filename": this.makeTimestampedFilename(attachment["filename"], attachment["timemodified"]),
                        "filepath": this.makeStringPathSafe(module["name"]) + cur_assignment["filepath"],
                        "timestamp": attachment["timemodified"],
                        "sourceType": "assignment",
                        "moduleName": module["name"]
                      })
                      discoveredFiles++;
                    }
                  }
                }

              }
              catch (e) {
                if (e instanceof MoodleError) {
                  if (e.moodleerrorcode === "requireloginerror") {
                    console.log(`Could not access assignment ${module["name"]}. Skipping.`);
                  } // that assignment is no longer accessible.
                }
                else {
                  throw e;
                }
              }

            }
          }
        }
      }
      scannedCourses++;
      this.emitProgress(onProgress, {
        stage: "catalog",
        title: "Reading Moodle",
        detail: `Found ${discoveredFiles} file${discoveredFiles === 1 ? "" : "s"}`,
        current: scannedCourses,
        total: courses.length,
        fileCount: discoveredFiles,
        percent: 2 + (scannedCourses / courses.length) * 18
      });
    }

    // Now, we have all the files!
    return this.files;
  }

  recordFailedFile(entry, error, progressState) {
    progressState.failedFiles.push({
      course: entry.course,
      section: entry.section,
      filename: entry.module["filename"],
      reason: error?.message || "Unknown download error"
    });
  }

  markFileProcessed(entry, progressState, onProgress, status) {
    progressState.processedFiles++;
    if (status === "success") {
      progressState.successfulFiles++;
    }

    const percent = 20 + (progressState.processedFiles / progressState.totalFiles) * 70;
    this.emitProgress(onProgress, {
      stage: status === "failed" ? "retry" : "download",
      title: status === "failed" ? "Skipped after retries" : "Downloading files",
      detail: entry.module["filename"],
      course: entry.course,
      current: progressState.processedFiles,
      total: progressState.totalFiles,
      fileCount: progressState.totalFiles,
      failedCount: progressState.failedFiles.length,
      percent
    });
  }

  async fetchFileWithRetry(entry, progressState, onProgress, options, readResponse) {
    const retryLimit = options.retryLimit ?? 2;
    const queueControl = options.queueControl;
    let lastError = null;

    for (let attempt = 0; attempt <= retryLimit; attempt++) {
      await this.waitForQueue(queueControl);

      const controller = new AbortController();
      if (queueControl?.setAbortController) {
        queueControl.setAbortController(controller);
      }

      try {
        let bodyContent = new MoodleFormData();
        bodyContent.append("token", this.token);
        let response = await fetch(entry.module["fileurl"], {
          method: "POST",
          body: bodyContent,
          headers: this.headersList,
          signal: controller.signal
        });

        if (!response.ok) {
          throw new Error(`Failed to download ${entry.module["filename"]} (${response.status} ${response.statusText})`);
        }

        return await readResponse(response);
      }
      catch (error) {
        if (queueControl?.isCancelled?.() || error.name === "AbortError") {
          throw new Error("Download cancelled.");
        }

        lastError = error;
        if (attempt < retryLimit) {
          this.emitProgress(onProgress, {
            stage: "retry",
            title: "Retrying file",
            detail: `${entry.module["filename"]} (${attempt + 2}/${retryLimit + 1})`,
            course: entry.course,
            current: progressState.processedFiles,
            total: progressState.totalFiles,
            fileCount: progressState.totalFiles,
            failedCount: progressState.failedFiles.length,
            percent: 20 + (progressState.processedFiles / progressState.totalFiles) * 70
          });
          await delay(RETRY_DELAY_MS * (attempt + 1));
        }
      }
      finally {
        if (queueControl?.setAbortController) {
          queueControl.setAbortController(null);
        }
      }
    }

    this.recordFailedFile(entry, lastError, progressState);
    return null;
  }

  async addCourseToZip(zip, course, progressState, onProgress, options = {}) {
    const files = options.files || this.files;
    const coursefolder = zip.folder(this.makeStringPathSafe(course));
    let sections = files[course];
    let addedFiles = 0;

    for (let section in sections) {
      const sectionfolder = coursefolder.folder(section);
      for (let module of sections[section]) {
        const entry = { course, section, module };
        const data = await this.fetchFileWithRetry(
          entry,
          progressState,
          onProgress,
          options,
          response => response.blob()
        );

        if (!data) {
          this.markFileProcessed(entry, progressState, onProgress, "failed");
          continue;
        }

        sectionfolder.file(this.makeZipEntryPath(module["filepath"], module["filename"]), data, {
          date: new Date(module["timestamp"] * 1000)
        });
        addedFiles++;

        this.markFileProcessed(entry, progressState, onProgress, "success");
      }
    }

    return addedFiles;
  }

  async saveZip(zip, filename, progressState, onProgress) {
    const basePercent = 20 + (progressState.processedFiles / progressState.totalFiles) * 70;
    this.emitProgress(onProgress, {
      stage: "zip",
      title: "Packing archive",
      detail: filename,
      current: progressState.processedFiles,
      total: progressState.totalFiles,
      fileCount: progressState.totalFiles,
      failedCount: progressState.failedFiles.length,
      percent: Math.min(98, basePercent)
    });

    const blob = await zip.generateAsync(DOWNLOAD_ZIP_OPTIONS, (metadata) => {
      this.emitProgress(onProgress, {
        stage: "zip",
        title: "Packing archive",
        detail: filename,
        current: progressState.processedFiles,
        total: progressState.totalFiles,
        fileCount: progressState.totalFiles,
        failedCount: progressState.failedFiles.length,
        percent: Math.min(99, basePercent + (metadata.percent / 100) * 5)
      });
    });

    saveAs(blob, filename);
    progressState.savedArchives++;
    progressState.savedArchiveNames.push(filename);
    const isComplete = progressState.processedFiles >= progressState.totalFiles;

    this.emitProgress(onProgress, {
      stage: "save",
      title: isComplete ? "Archive ready" : "Archive saved",
      detail: filename,
      current: progressState.processedFiles,
      total: progressState.totalFiles,
      fileCount: progressState.totalFiles,
      failedCount: progressState.failedFiles.length,
      percent: isComplete ? 100 : Math.min(95, basePercent + 5)
    });
  }

  getCourseFilename(config, course) {
    if (typeof config.filenameByCourse === "function") {
      return config.filenameByCourse(course);
    }

    if (config.filenameByCourse?.[course]) {
      return config.filenameByCourse[course];
    }

    return `${config.archivePrefix || "MoodleArchive"}_${this.makeStringPathSafe(course)}.zip`;
  }

  makeProgressState(totalFiles) {
    return {
      processedFiles: 0,
      successfulFiles: 0,
      failedFiles: [],
      savedArchives: 0,
      savedArchiveNames: [],
      totalFiles
    };
  }

  async createStreamingWriter(filename) {
    const fileHandle = await window.showSaveFilePicker({
      suggestedName: filename,
      types: [
        {
          description: "ZIP archive",
          accept: { [ZIP_MIME_TYPE]: [".zip"] }
        }
      ]
    });

    const writer = await fileHandle.createWritable();
    return {
      writer,
      bytesWritten: 0
    };
  }

  async writeZipBytes(writerState, bytes) {
    await writerState.writer.write(bytes);
    writerState.bytesWritten += bytes.length;
  }

  async streamEntryToZip(writerState, entry, response, centralDirectory, progressState, onProgress) {
    if (!response.body) {
      throw new Error("This browser cannot stream file responses into ZIP archives.");
    }

    const entryPath = this.makeArchiveEntryPath(entry);
    const pathBytes = encodeUtf8(entryPath);
    const dosParts = getDosDateParts(new Date(entry.module["timestamp"] * 1000));
    const localHeaderOffset = writerState.bytesWritten;
    let crc = -1;
    let size = 0;

    await this.writeZipBytes(writerState, makeLocalHeader(pathBytes, dosParts));

    const reader = response.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }

      crc = updateCrc32(crc, value);
      size += value.length;
      if (size > ZIP_32_LIMIT || writerState.bytesWritten > ZIP_32_LIMIT) {
        throw new Error("This archive is too large for browser streaming ZIP mode.");
      }
      await this.writeZipBytes(writerState, value);
    }

    const finalCrc = finishCrc32(crc);
    await this.writeZipBytes(writerState, makeDataDescriptor(finalCrc, size));
    centralDirectory.push({
      pathBytes,
      dosParts,
      crc: finalCrc,
      size,
      offset: localHeaderOffset
    });

    this.markFileProcessed(entry, progressState, onProgress, "success");
  }

  async saveStreamingZip(filename, entries, progressState, onProgress, options = {}) {
    const writerState = await this.createStreamingWriter(filename);
    const centralDirectory = [];

    try {
      for (let entry of entries) {
        const response = await this.fetchFileWithRetry(
          entry,
          progressState,
          onProgress,
          options,
          currentResponse => currentResponse
        );

        if (!response) {
          this.markFileProcessed(entry, progressState, onProgress, "failed");
          continue;
        }

        await this.streamEntryToZip(writerState, entry, response, centralDirectory, progressState, onProgress);
      }

      if (centralDirectory.length === 0) {
        await writerState.writer.abort();
        return false;
      }

      const centralDirectoryOffset = writerState.bytesWritten;
      for (let entry of centralDirectory) {
        await this.writeZipBytes(writerState, makeCentralDirectoryHeader(entry));
      }
      const centralDirectorySize = writerState.bytesWritten - centralDirectoryOffset;
      await this.writeZipBytes(
        writerState,
        makeEndOfCentralDirectory(centralDirectory.length, centralDirectorySize, centralDirectoryOffset)
      );
      await writerState.writer.close();

      progressState.savedArchives++;
      progressState.savedArchiveNames.push(filename);
      this.emitProgress(onProgress, {
        stage: "save",
        title: progressState.processedFiles >= progressState.totalFiles ? "Archive ready" : "Archive saved",
        detail: filename,
        current: progressState.processedFiles,
        total: progressState.totalFiles,
        fileCount: progressState.totalFiles,
        failedCount: progressState.failedFiles.length,
        percent: progressState.processedFiles >= progressState.totalFiles ? 100 : Math.min(95, 20 + (progressState.processedFiles / progressState.totalFiles) * 70)
      });
      return true;
    }
    catch (error) {
      try {
        await writerState.writer.abort();
      }
      catch (_) {
        // The browser may already have closed the writer after a cancelled picker or aborted write.
      }
      throw error;
    }
  }

  async downloadFilesWithStreamingZip(onProgress, config, progressState, courseNames) {
    const files = config.files || this.files;
    const splitByCourse = config.splitByCourse ?? false;

    if (splitByCourse) {
      for (let course of courseNames) {
        const entries = this.getFileEntries(files, course);
        if (entries.length === 0) {
          continue;
        }

        await this.saveStreamingZip(this.getCourseFilename(config, course), entries, progressState, onProgress, config);
      }
    }
    else {
      await this.saveStreamingZip(config.filename || `${config.archivePrefix || "MoodleArchive"}.zip`, this.getFileEntries(files), progressState, onProgress, config);
    }

    return {
      failedFiles: progressState.failedFiles,
      savedArchives: progressState.savedArchiveNames,
      streamed: true
    };
  }

  async downloadFilesWithBlobZip(onProgress, config, progressState, courseNames) {
    const files = config.files || this.files;
    const splitByCourse = config.splitByCourse ?? false;

    if (splitByCourse) {
      for (let course of courseNames) {
        if (this.countCourseFiles(course, files) === 0) {
          continue;
        }

        const zip = new JSZip();
        const addedFiles = await this.addCourseToZip(zip, course, progressState, onProgress, config);
        if (addedFiles > 0) {
          await this.saveZip(zip, this.getCourseFilename(config, course), progressState, onProgress);
        }
      }
    }
    else {
      const zip = new JSZip();
      for (let course of courseNames) {
        if (this.countCourseFiles(course, files) === 0) {
          continue;
        }
        await this.addCourseToZip(zip, course, progressState, onProgress, config);
      }

      if (progressState.successfulFiles > 0) {
        await this.saveZip(zip, config.filename || `${config.archivePrefix || "MoodleArchive"}.zip`, progressState, onProgress);
      }
    }

    return {
      failedFiles: progressState.failedFiles,
      savedArchives: progressState.savedArchiveNames,
      streamed: false
    };
  }

  async downloadFilesIntoZIP(onProgress, options = {}) {
    const config = typeof options === "string" ? { filename: options } : options;
    const files = config.files || this.files;
    const courseNames = Object.keys(files);
    const totalFiles = this.countFiles(files);

    if (totalFiles === 0) {
      throw new Error("No downloadable files were found in the selected courses.");
    }

    const progressState = this.makeProgressState(totalFiles);
    const archivePrefix = config.archivePrefix || "MoodleArchive";
    const useStreamingZip = config.useStreamingZip ?? this.canUseStreamingZip();

    this.emitProgress(onProgress, {
      stage: "download",
      title: useStreamingZip ? "Starting streaming download" : "Starting download",
      detail: `${totalFiles} file${totalFiles === 1 ? "" : "s"} queued`,
      current: 0,
      total: totalFiles,
      fileCount: totalFiles,
      failedCount: 0,
      percent: 20
    });

    const downloadConfig = {
      ...config,
      archivePrefix,
      files
    };

    const result = useStreamingZip
      ? await this.downloadFilesWithStreamingZip(onProgress, downloadConfig, progressState, courseNames)
      : await this.downloadFilesWithBlobZip(onProgress, downloadConfig, progressState, courseNames);

    if (result.savedArchives.length === 0 && result.failedFiles.length > 0) {
      throw new Error("Every queued file failed to download. Try again after checking your Moodle session.");
    }

    return result;
  }
}

class MoodleFormData extends FormData {
  constructor(args) {
    super(args);
    this.append("moodlewsrestformat", "json")
  }
}

class MoodleError extends Error {
  constructor(errorobj) {
    super(errorobj["message"]);
    this.moodleexception = errorobj["exception"];
    this.moodleerrorcode = errorobj["errorcode"];
    this.message = errorobj["message"];
  }
}
