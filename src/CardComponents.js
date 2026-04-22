import React, { memo } from 'react';
import { instanceOf } from 'prop-types';
import { Cookies } from 'react-cookie';
import { Buffer } from 'buffer';

import Card from 'react-bootstrap/Card';
import Button from 'react-bootstrap/Button';
import Form from 'react-bootstrap/Form';
import FloatingLabel from 'react-bootstrap/FloatingLabel';
import Badge from 'react-bootstrap/Badge';
import { LoginFailedToast, DownloadFailedToast } from "./Toasts";
import { DownloadPreviewModal } from "./Modals";

import { AuthService } from './AuthService';

const RECENT_ARCHIVES_KEY = "moodle_recent_archives";

const FILE_FILTER_OPTIONS = [
    { key: "pdf", label: "PDFs" },
    { key: "ppt", label: "PPTs" },
    { key: "video", label: "Videos" },
    { key: "assignments", label: "Assignments" },
    { key: "other", label: "Other" }
];

const DEFAULT_FILE_FILTERS = FILE_FILTER_OPTIONS.reduce((filters, option) => {
    filters[option.key] = true;
    return filters;
}, {});

class DownloadQueueControl {
    constructor(onChange) {
        this.paused = false;
        this.cancelled = false;
        this.abortController = null;
        this.waiters = [];
        this.onChange = onChange;
    }

    pause() {
        if (!this.cancelled) {
            this.paused = true;
            this.onChange?.();
        }
    }

    resume() {
        this.paused = false;
        const waiters = this.waiters;
        this.waiters = [];
        waiters.forEach(resolve => resolve());
        this.onChange?.();
    }

    cancel() {
        this.cancelled = true;
        this.abortController?.abort();
        this.resume();
        this.onChange?.();
    }

    isCancelled() {
        return this.cancelled;
    }

    throwIfCancelled() {
        if (this.cancelled) {
            throw new Error("Download cancelled.");
        }
    }

    waitIfPaused() {
        if (!this.paused || this.cancelled) {
            return Promise.resolve();
        }

        return new Promise(resolve => {
            this.waiters.push(resolve);
        });
    }

    setAbortController(controller) {
        this.abortController = controller;
    }
}

function makeFileNameSafe(value) {
    return String(value || "MoodleArchive")
        .replace(/[\\/:*?"<>|]+/g, "-")
        .replace(/\s+/g, "_") || "MoodleArchive";
}

function readRecentArchives() {
    try {
        return JSON.parse(localStorage.getItem(RECENT_ARCHIVES_KEY) || "[]");
    }
    catch (error) {
        console.warn("Ignoring invalid recent archive list:", error);
        return [];
    }
}

function saveRecentArchives(archiveNames) {
    const recentArchives = [
        ...archiveNames.map(name => ({ name, timestamp: Date.now() })),
        ...readRecentArchives()
    ].slice(0, 5);
    localStorage.setItem(RECENT_ARCHIVES_KEY, JSON.stringify(recentArchives));
    return recentArchives;
}

export function normalizeCourseIds(ids) {
    if (!Array.isArray(ids)) {
        return [];
    }

    return [...new Set(
        ids
            .map(id => String(id ?? "").trim())
            .filter(Boolean)
    )];
}

export function readSavedSelectedCourseIds(cookies) {
    const savedSelection = cookies.get("selectedcoursesids");
    if (!savedSelection) {
        return [];
    }

    try {
        return normalizeCourseIds(JSON.parse(Buffer.from(savedSelection, "base64").toString('utf-8')));
    }
    catch (error) {
        console.warn("Ignoring invalid saved Moodle course selection:", error);
        return [];
    }
}

export function getValidSelectedCourseIds(selectedCourseIds, courses) {
    const validCourseIds = new Set(courses.map(course => course.id.toString()));
    return normalizeCourseIds(selectedCourseIds).filter(id => validCourseIds.has(id));
}

export function getSelectedCourses(courses, selectedCourseIds) {
    const selectedCourseIdSet = new Set(getValidSelectedCourseIds(selectedCourseIds, courses));
    return courses.filter(course => selectedCourseIdSet.has(course.id.toString()));
}

function saveSelectedCourseIds(cookies, selectedCourseIds) {
    let oneyearlater = new Date(new Date().setFullYear(new Date().getFullYear() + 1));
    let encodedString = Buffer.from(JSON.stringify(normalizeCourseIds(selectedCourseIds))).toString('base64');
    cookies.set('selectedcoursesids', encodedString, { expires: oneyearlater });
}

function filterCourses(courses, searchTerm) {
    const normalizedSearchTerm = searchTerm.toLowerCase();
    return courses.filter(course =>
        course.displayname.toLowerCase().includes(normalizedSearchTerm) ||
        course.shortname.toLowerCase().includes(normalizedSearchTerm) ||
        course.fullname.toLowerCase().includes(normalizedSearchTerm)
    );
}

function makeArchivePrefix(selectedCourses) {
    const timestamp = new Date().toISOString().split('T')[0];
    const courseNames = selectedCourses.map(course => course.shortname).join('_');
    return `${makeFileNameSafe(courseNames)}_${timestamp}`;
}

function makeCourseArchiveFilename(courseShortname) {
    const timestamp = new Date().toISOString().split('T')[0];
    return `${makeFileNameSafe(courseShortname)}_${timestamp}.zip`;
}

function getFileExtension(file) {
    const filename = file?.filename || "";
    const extensionIndex = filename.lastIndexOf(".");
    return extensionIndex >= 0 ? filename.slice(extensionIndex + 1).toLowerCase() : "";
}

function getFileCategory(file) {
    if (file?.sourceType === "assignment") {
        return "assignments";
    }

    const extension = getFileExtension(file);
    if (extension === "pdf") {
        return "pdf";
    }
    if (["ppt", "pptx", "pps", "ppsx"].includes(extension)) {
        return "ppt";
    }
    if (["mp4", "mov", "mkv", "avi", "webm", "m4v"].includes(extension)) {
        return "video";
    }

    return "other";
}

function shouldIncludeFile(file, filters) {
    return Boolean(filters[getFileCategory(file)]);
}

function filterFilesForDownload(files, filters) {
    const filteredFiles = {};

    for (let course in files) {
        filteredFiles[course] = {};
        for (let section in files[course]) {
            const sectionFiles = files[course][section].filter(file => shouldIncludeFile(file, filters));
            if (sectionFiles.length > 0) {
                filteredFiles[course][section] = sectionFiles;
            }
        }
    }

    return filteredFiles;
}

function countFilesInArchive(files) {
    let count = 0;
    for (let course in files) {
        for (let section in files[course]) {
            count += files[course][section].length;
        }
    }
    return count;
}

function countFilesByCourse(files) {
    const counts = {};
    for (let course in files) {
        counts[course] = 0;
        for (let section in files[course]) {
            counts[course] += files[course][section].length;
        }
    }
    return counts;
}

function buildPreviewTree(files, filters) {
    const filteredFiles = filterFilesForDownload(files, filters);

    return Object.keys(filteredFiles).map(course => {
        const sections = Object.keys(filteredFiles[course]).map(section => ({
            name: section,
            files: filteredFiles[course][section]
        }));

        return {
            course,
            sections,
            fileCount: sections.reduce((count, section) => count + section.files.length, 0)
        };
    }).filter(course => course.fileCount > 0);
}

function isSessionExpiredError(error) {
    const errorText = `${error?.message || ""} ${error?.moodleerrorcode || ""}`.toLowerCase();
    return errorText.includes("invalid token")
        || errorText.includes("requirelogin")
        || errorText.includes("session")
        || errorText.includes("token expired");
}

// Memoized CourseCard component for better performance
const CourseCard = memo(({ course, isSelected, onToggle, fileCount }) => (
    <div 
        className={`course-card ${isSelected ? 'selected' : ''}`}
        onClick={() => onToggle(course.id)}
        onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onToggle(course.id);
            }
        }}
        role="button"
        tabIndex={0}
        aria-pressed={isSelected}
    >
        <Form.Check 
            className="course-card-checkbox"
            type="checkbox"
            checked={isSelected}
            onChange={() => {}} // Handled by card click
        />
        <div className="course-card-title">{course.displayname}</div>
        <div className="course-card-subtitle">{course.shortname}</div>
        {Number.isFinite(fileCount) && (
            <div className="course-card-count">{fileCount} file{fileCount === 1 ? "" : "s"} ready</div>
        )}
    </div>
));

export class LoginCard extends React.Component { // Custom Card for Login
    static propTypes = {
        cookies: instanceOf(Cookies).isRequired
    };

    constructor(props) { // Props are inherited properties one could pass.
        super(props)
        const { cookies } = props;
        // Set the default state here
        this.state = {
            wentthruvalidationbefore: false,
            username: cookies.get("username") || null,
            password: null,
            backend: cookies.get("backend") || "https://lms.ssn.edu.in/",
            custombackend: (cookies.get("custombackend") && JSON.parse(cookies.get("custombackend"))) || false,
            borderstyle: "light",
            loginfailed: false,
            loginfailurereason: null,
        }

        this.handleUsernameChange = this.handleUsernameChange.bind(this);
        this.handlePasswordChange = this.handlePasswordChange.bind(this);
        this.handleBackendSelectorChange = this.handleBackendSelectorChange.bind(this);
        this.handleSubmit = this.handleSubmit.bind(this);
        this.handleCustomBackendInput = this.handleCustomBackendInput.bind(this);
        this.setMoodleClient = this.setMoodleClient.bind(this);
    }

    setMoodleClient(client) {
        this.props.setMoodleClient(client);
    }
    handleUsernameChange(event) {
        this.setState({ username: event.target.value });
    }
    handlePasswordChange(event) {
        this.setState({ password: event.target.value });
    }
    handleBackendSelectorChange(event) {
        // Backend has changed, so we have to reset the
        // moodle client.
        this.props.setMoodleClient(null);
        if (event.target.value === "custom") {
            this.setState({ custombackend: true });
        }
        else { this.setState({ backend: event.target.value, custombackend: false }); }
    }

    handleCustomBackendInput(event) {
        this.setState({ backend: event.target.value });
    }
    async handleSubmit(event) {
        event.preventDefault();
        const { cookies } = this.props;
        const form = event.currentTarget;
        if (form.checkValidity() === false) {
            this.setState({ wentthruvalidationbefore: false });
            event.preventDefault();
            event.stopPropagation();

        }
        else {
            this.props.setAwaitLogin(true);
            try {
                // Use AuthService for login
                const moodleclient = await AuthService.login(
                    this.state.username, 
                    this.state.password, 
                    this.state.backend
                );
                
                this.props.setAwaitLogin(false)
                this.setState({ borderstyle: "success", loginfailed: false, loginfailurereason: null });
                this.setMoodleClient(moodleclient);

                // Still save preferences in cookies for UI convenience
                let oneyearlater = new Date(new Date().setFullYear(new Date().getFullYear() + 1));
                cookies.set('username', this.state.username, { expires: oneyearlater });
                cookies.set('custombackend', this.state.custombackend, { expires: oneyearlater });
                cookies.set('backend', this.state.backend, { expires: oneyearlater });
            }
            catch (e) {
                this.setState({ borderstyle: "danger", loginfailurereason: e.message, loginfailed: true });
                this.setMoodleClient(null);
            }
            this.props.setAwaitLogin(false)
        }

        this.setState({ wentthruvalidationbefore: true })
    }

    render() {
        const { cookies } = this.props;
        return <Card className='login-card' border={this.state.borderstyle}>
            <Card.Header className="text-center">
                <h4 className="mb-0">Login to Moodle</h4>
            </Card.Header>
            <Card.Body>
                {this.props.sessionMessage && (
                    <div className="session-message">{this.props.sessionMessage}</div>
                )}
                <Form onSubmit={this.handleSubmit} noValidate validated={this.state.wentthruvalidationbefore}>

                    <Form.Group className="mb-3" controlId="moodleusernameform">
                        <FloatingLabel controlId="floatingUsername" label="Moodle Username">
                            <Form.Control type="text" placeholder="Moodle Username" defaultValue={this.state.username} onChange={this.handleUsernameChange} required />
                        </FloatingLabel>
                        <Form.Control.Feedback type="invalid">
                            Please choose a username.
                        </Form.Control.Feedback>
                    </Form.Group>

                    <Form.Group className="mb-3" controlId="moodlepasswordform">
                        <FloatingLabel controlId="floatingPassword" label="Password">
                            <Form.Control type="password" placeholder="Password" onChange={this.handlePasswordChange} required />
                        </FloatingLabel>
                        <Form.Control.Feedback type="invalid">
                            Please enter your password.
                        </Form.Control.Feedback>
                    </Form.Group>

                    <Form.Group className="mb-3" controlId="moodlebackendselectform">
                        <Form.Label>Moodle Backend:</Form.Label>
                        <Form.Select
                            aria-label="Moodle Backend Selector"
                            onChange={this.handleBackendSelectorChange}
                            defaultValue={this.state.custombackend ? "custom" : this.state.backend}
                            required>
                            <option value="https://lms.ssn.edu.in/">SSN College LMS</option>
                            <option value="https://lms-old.ssn.edu.in">SSN College LMS (old)</option>
                            <option value="https://lms.snuchennai.edu.in/">SNU Chennai LMS</option>
                            <option value="https://lms-old.snuchennai.edu.in">SNU Chennai LMS (old)</option>
                            <option value="custom">Custom Backend (Experimental!)</option>
                        </Form.Select>
                    </Form.Group>
                    {
                        this.state.custombackend &&
                        <Form.Group className="mb-3" controlId="moodlecustombackendform">
                            <Form.Control
                                type="url"
                                placeholder="https://school.moodledemo.net/"
                                defaultValue={cookies.get("custombackend") && JSON.parse(cookies.get("custombackend")) ? this.state.backend : undefined}
                                onChange={this.handleCustomBackendInput}
                                required={this.state.custombackend} />
                            <Form.Control.Feedback type="invalid">
                                Please enter a proper URL.
                            </Form.Control.Feedback>
                        </Form.Group>
                    }
                    <div className="d-grid">
                        <Button variant="primary" size="lg" type='submit'>
                            Log In
                        </Button>
                    </div>
                    <LoginFailedToast showToast={this.state.loginfailed} failureReason={this.state.loginfailurereason}></LoginFailedToast>
                </Form>
            </Card.Body>
        </Card>
    }
}

export class CourseSelectCard extends React.Component {
    static propTypes = {
        cookies: instanceOf(Cookies).isRequired
    };
    constructor(props) {
        super(props);
        const { cookies } = props;
        this.state = {
            borderstyle: "light",
            wentthruvalidationbefore: false,
            courses: [],
            filteredCourses: [],
            searchTerm: "",
            selectedcoursesids: readSavedSelectedCourseIds(cookies),
            downloadfailed: false,
            downloadfailurereason: null,
            downloadProgress: 0,
            fileCountsByCourse: {},
            previewFiles: null,
            showDownloadPreview: false,
            fileFilters: { ...DEFAULT_FILE_FILTERS },
            zipMode: "single",
            recentArchives: readRecentArchives(),
        }

        this.handleSubmit = this.handleSubmit.bind(this);
        this.handleSearchChange = this.handleSearchChange.bind(this);
        this.toggleCourseSelection = this.toggleCourseSelection.bind(this);
        this.selectAllFiltered = this.selectAllFiltered.bind(this);
        this.clearSelection = this.clearSelection.bind(this);
        this.updateProgress = this.updateProgress.bind(this);
        this.closeDownloadPreview = this.closeDownloadPreview.bind(this);
        this.startPreviewDownload = this.startPreviewDownload.bind(this);
        this.toggleFileFilter = this.toggleFileFilter.bind(this);
        this.setZipMode = this.setZipMode.bind(this);
        this.pauseDownload = this.pauseDownload.bind(this);
        this.resumeDownload = this.resumeDownload.bind(this);
        this.cancelDownload = this.cancelDownload.bind(this);
        this.refreshLoadingControls = this.refreshLoadingControls.bind(this);
        this.downloadQueueControl = null;
    }

    updateProgress(progress) {
        const normalizedProgress = typeof progress === "number" ? { percent: progress } : (progress || {});
        const percent = Number.isFinite(normalizedProgress.percent) ? normalizedProgress.percent : 0;
        const queueControl = this.downloadQueueControl;

        this.setState({ downloadProgress: percent });
        this.props.setLoading(true, {
            stage: normalizedProgress.stage || "download",
            title: queueControl?.paused ? "Download paused" : (normalizedProgress.title || "Downloading files"),
            detail: normalizedProgress.detail || "",
            course: normalizedProgress.course,
            current: normalizedProgress.current,
            total: normalizedProgress.total,
            fileCount: normalizedProgress.fileCount,
            failedCount: normalizedProgress.failedCount,
            paused: Boolean(queueControl?.paused),
            actions: queueControl ? this.getLoadingActions() : null,
            percent
        });
    }

    getLoadingActions() {
        return {
            onPause: this.pauseDownload,
            onResume: this.resumeDownload,
            onCancel: this.cancelDownload
        };
    }

    refreshLoadingControls() {
        if (!this.downloadQueueControl) {
            return;
        }

        this.props.setLoading(true, {
            stage: this.downloadQueueControl.paused ? "pause" : "download",
            title: this.downloadQueueControl.paused ? "Download paused" : "Downloading files",
            detail: this.downloadQueueControl.paused ? "The queue will resume from the next file" : "Queue is running",
            paused: this.downloadQueueControl.paused,
            actions: this.getLoadingActions()
        });
    }

    pauseDownload() {
        this.downloadQueueControl?.pause();
    }

    resumeDownload() {
        this.downloadQueueControl?.resume();
    }

    cancelDownload() {
        this.downloadQueueControl?.cancel();
    }

    async componentDidMount() {
        const { cookies } = this.props;

        this.props.setLoading(true, {
            stage: "courses",
            title: "Loading courses",
            detail: "Reading your Moodle course list",
            percent: 0
        })
        try {
            await this.props.moodleclient.getUserID();
            const courses = await this.props.moodleclient.getUserCourses();
            const selectedcoursesids = getValidSelectedCourseIds(this.state.selectedcoursesids, courses);

            if (selectedcoursesids.length !== this.state.selectedcoursesids.length) {
                saveSelectedCourseIds(cookies, selectedcoursesids);
            }

            this.setState({ courses, filteredCourses: filterCourses(courses, this.state.searchTerm), selectedcoursesids })
        }
        catch (e) {
            console.log(e);
            if (isSessionExpiredError(e)) {
                this.props.onSessionExpired?.("Your Moodle session expired. Log in again and your course selection will stay ready.");
                return;
            }
            this.setState({ borderstyle: "danger", downloadfailurereason: e.message, downloadfailed: true });
        }
        finally {
            this.props.setLoading(false)
        }
    }

    handleSearchChange(event) {
        const searchTerm = event.target.value.toLowerCase();
        const filteredCourses = filterCourses(this.state.courses, searchTerm);
        this.setState({ searchTerm, filteredCourses });
    }

    toggleCourseSelection(courseId) {
        const courseIdStr = courseId.toString();
        this.setState(prevState => {
            const selectedcoursesids = normalizeCourseIds(prevState.selectedcoursesids);
            const newSelection = selectedcoursesids.includes(courseIdStr)
                ? selectedcoursesids.filter(id => id !== courseIdStr)
                : [...selectedcoursesids, courseIdStr];
            return { selectedcoursesids: newSelection };
        }, () => {
            saveSelectedCourseIds(this.props.cookies, this.state.selectedcoursesids);
        });
    }

    selectAllFiltered() {
        const filteredIds = this.state.filteredCourses.map(course => course.id.toString());
        const newSelection = normalizeCourseIds([...this.state.selectedcoursesids, ...filteredIds]);
        this.setState({ selectedcoursesids: newSelection }, () => {
            saveSelectedCourseIds(this.props.cookies, this.state.selectedcoursesids);
        });
    }

    clearSelection() {
        this.setState({ selectedcoursesids: [] }, () => {
            saveSelectedCourseIds(this.props.cookies, []);
        });
    }

    async handleSubmit(event) {
        event.preventDefault();
        const { cookies } = this.props;
        const selectedCourses = getSelectedCourses(this.state.courses, this.state.selectedcoursesids);
        const selectedCourseIds = selectedCourses.map(course => course.id.toString());
        
        this.setState({ downloadfailed: false, downloadfailurereason: null, borderstyle: "light", downloadProgress: 0 })
        if (selectedCourses.length === 0) {
            this.setState({
                borderstyle: "danger",
                downloadfailurereason: "Select at least one valid Moodle course before downloading.",
                downloadfailed: true,
                selectedcoursesids: []
            });
            saveSelectedCourseIds(cookies, []);
            return;
        }

        this.setState({ selectedcoursesids: selectedCourseIds });
        this.props.setLoading(true, {
            stage: "catalog",
            title: "Building preview",
            detail: "Scanning selected courses before downloading",
            current: 0,
            total: selectedCourses.length,
            percent: 0
        })
        try {
            await this.props.moodleclient.getFilesForDownload(selectedCourses, this.updateProgress);
            saveSelectedCourseIds(cookies, selectedCourseIds);
            const previewFiles = this.props.moodleclient.files;
            const fileCountsByCourse = countFilesByCourse(previewFiles);

            this.setState({
                previewFiles,
                fileCountsByCourse,
                showDownloadPreview: true,
                downloadProgress: 0
            });
        }
        catch (e) {
            console.log(e);
            if (isSessionExpiredError(e)) {
                this.props.onSessionExpired?.("Your Moodle session expired while scanning courses. Log in again to continue.");
                return;
            }
            this.setState({ borderstyle: "danger", downloadfailurereason: e.message, downloadfailed: true });
        }
        finally {
            this.props.setLoading(false);
            this.setState({ downloadProgress: 0 });
        }
    }

    closeDownloadPreview() {
        this.setState({ showDownloadPreview: false });
    }

    toggleFileFilter(filterKey) {
        this.setState(prevState => ({
            fileFilters: {
                ...prevState.fileFilters,
                [filterKey]: !prevState.fileFilters[filterKey]
            }
        }));
    }

    setZipMode(zipMode) {
        this.setState({ zipMode });
    }

    async startPreviewDownload() {
        const selectedCourses = getSelectedCourses(this.state.courses, this.state.selectedcoursesids);
        const filteredFiles = filterFilesForDownload(this.state.previewFiles || {}, this.state.fileFilters);
        const filteredFileCount = countFilesInArchive(filteredFiles);
        const archivePrefix = makeArchivePrefix(selectedCourses);

        if (filteredFileCount === 0) {
            this.setState({
                borderstyle: "danger",
                downloadfailurereason: "No files match the selected filters.",
                downloadfailed: true
            });
            return;
        }

        this.downloadQueueControl = new DownloadQueueControl(this.refreshLoadingControls);
        this.setState({
            showDownloadPreview: false,
            downloadfailed: false,
            downloadfailurereason: null,
            downloadProgress: 0
        });
        this.props.setLoading(true, {
            stage: "download",
            title: "Starting download queue",
            detail: `${filteredFileCount} file${filteredFileCount === 1 ? "" : "s"} queued`,
            current: 0,
            total: filteredFileCount,
            fileCount: filteredFileCount,
            paused: false,
            actions: this.getLoadingActions(),
            percent: 0
        });

        try {
            const result = await this.props.moodleclient.downloadFilesIntoZIP(this.updateProgress, {
                filename: `${archivePrefix}.zip`,
                filenameByCourse: course => makeCourseArchiveFilename(course),
                archivePrefix,
                splitByCourse: this.state.zipMode === "separate",
                files: filteredFiles,
                retryLimit: 2,
                queueControl: this.downloadQueueControl
            });

            const recentArchives = saveRecentArchives(result.savedArchives);
            this.setState({ recentArchives });

            if (result.failedFiles.length > 0) {
                const failedNames = result.failedFiles.slice(0, 5).map(file => file.filename).join(", ");
                this.setState({
                    borderstyle: "danger",
                    downloadfailurereason: `${result.failedFiles.length} file${result.failedFiles.length === 1 ? "" : "s"} failed after retries: ${failedNames}`,
                    downloadfailed: true
                });
            }
        }
        catch (e) {
            console.log(e);
            if (isSessionExpiredError(e)) {
                this.props.onSessionExpired?.("Your Moodle session expired during download. Log in again to continue.");
                return;
            }
            this.setState({ borderstyle: "danger", downloadfailurereason: e.message, downloadfailed: true });
        }
        finally {
            this.downloadQueueControl = null;
            this.props.setLoading(false);
            this.setState({ downloadProgress: 0 });
        }
    }

    render() {
        const {
            courses,
            filteredCourses,
            selectedcoursesids,
            searchTerm,
            downloadProgress,
            fileCountsByCourse,
            previewFiles,
            fileFilters,
            showDownloadPreview,
            zipMode,
            recentArchives
        } = this.state;
        const validSelectedCourseIds = getValidSelectedCourseIds(selectedcoursesids, courses);
        const selectedCourseIdSet = new Set(validSelectedCourseIds);
        const selectedCount = validSelectedCourseIds.length;
        const scannedFileCount = Object.values(fileCountsByCourse).reduce((count, courseCount) => count + courseCount, 0);
        const previewTree = previewFiles ? buildPreviewTree(previewFiles, fileFilters) : [];
        const totalFileCount = previewFiles ? countFilesInArchive(previewFiles) : 0;
        const filteredFileCount = previewFiles ? countFilesInArchive(filterFilesForDownload(previewFiles, fileFilters)) : 0;
        
        return <>
        <Card className='course-select-card' border={this.state.borderstyle}>
            <Card.Body>
                <div className="search-container mb-4">
                    <Form.Control
                        className="search-input"
                        type="text"
                        placeholder="Search courses (e.g., UCS2502, Microprocessors, CSE, Section B)"
                        value={searchTerm}
                        onChange={this.handleSearchChange}
                    />
                </div>

                <div className="archive-dashboard">
                    <div>
                        <span>Courses</span>
                        <strong>{courses.length}</strong>
                    </div>
                    <div>
                        <span>Selected</span>
                        <strong>{selectedCount}</strong>
                    </div>
                    <div>
                        <span>Scanned Files</span>
                        <strong>{scannedFileCount}</strong>
                    </div>
                    {recentArchives.length > 0 && (
                        <div className="recent-archives">
                            <span>Recent</span>
                            <strong>{recentArchives[0].name}</strong>
                        </div>
                    )}
                </div>
                
                <div className="selection-controls">
                    <div className="selection-info">
                        <Badge bg="primary" style={{fontSize: '1rem', padding: '0.5rem 1rem'}}>
                            {selectedCount} course{selectedCount !== 1 ? 's' : ''} selected
                        </Badge>
                    </div>
                    <div className="selection-buttons">
                        <Button variant="outline-primary" size="sm" onClick={this.selectAllFiltered}>
                            Select All Filtered ({filteredCourses.length})
                        </Button>
                        <Button variant="outline-secondary" size="sm" onClick={this.clearSelection}>
                            Clear All
                        </Button>
                    </div>
                </div>

                <div className="courses-grid">
                    {filteredCourses.map(course => (
                        <CourseCard
                            key={course.id}
                            course={course}
                            isSelected={selectedCourseIdSet.has(course.id.toString())}
                            fileCount={fileCountsByCourse[course.shortname]}
                            onToggle={this.toggleCourseSelection}
                        />
                    ))}
                </div>

                {filteredCourses.length === 0 && searchTerm && (
                    <div className="text-center py-5">
                        <h5 className="text-muted">No courses found matching "{searchTerm}"</h5>
                        <p className="text-muted">Try adjusting your search terms</p>
                    </div>
                )}

                <div className="download-section text-center">
                    <Form onSubmit={this.handleSubmit}>
                        <Button 
                            className="download-button" 
                            type='submit' 
                            disabled={selectedCount <= 0}
                        >
                            Download {selectedCount} Course{selectedCount !== 1 ? 's' : ''}
                        </Button>
                    </Form>
                    
                    {downloadProgress > 0 && (
                        <div className="download-inline-progress" aria-label={`Download ${Math.round(downloadProgress)}% complete`}>
                            <span style={{ width: `${Math.round(downloadProgress)}%` }} />
                        </div>
                    )}
                </div>
            </Card.Body>
            <DownloadFailedToast showToast={this.state.downloadfailed} failureReason={this.state.downloadfailurereason}></DownloadFailedToast>
        </Card>
        <DownloadPreviewModal
            show={showDownloadPreview}
            previewTree={previewTree}
            filters={fileFilters}
            filterOptions={FILE_FILTER_OPTIONS}
            zipMode={zipMode}
            onFilterToggle={this.toggleFileFilter}
            onZipModeChange={this.setZipMode}
            onStart={this.startPreviewDownload}
            onClose={this.closeDownloadPreview}
            selectedCourseCount={selectedCount}
            totalFileCount={totalFileCount}
            filteredFileCount={filteredFileCount}
        />
        </>
    }
}
