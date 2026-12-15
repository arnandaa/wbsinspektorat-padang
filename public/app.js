// WBS Inspektorat Kota Padang — Frontend Application Logic (Strict CSP & Cookie/CSRF Auth)

let reports = [];
let currentAdminFilter = 'all';
let currentAdminPage = 1;
const ADMIN_PAGE_SIZE = 5;
const AUDIT_PAGE_SIZE = 5;
let currentAuditPage = 1;
let currentAuditLevel = 'ALL';
let priorityIndex = 0;
let selectedFileBase64 = null;
let selectedFileName = '';
let adminSelectedFileBase64 = null;
let adminSelectedFileName = '';
let adminCsrfToken = null;
let isAdminAuthenticated = false;
let deferredInstallPrompt = null;

const ALLOWED_EXTENSIONS = ['pdf', 'jpg', 'jpeg', 'png', 'mp4', 'mov', 'heic'];
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const WELCOME_GUIDE_SEEN_KEY = 'wbs_guide_modal_seen_v1';

document.addEventListener('DOMContentLoaded', () => {
    registerServiceWorker();
    setupPwaInstallPrompt();
    bindEventListeners();
    initHeroOrbit3D();
    toggleIdentityFields(true);
    updateHomeStats();
    checkAdminSession().then(() => {
        handleHashRouting();
        initFirstVisitGuideModal();
    });
});

function hasSeenWelcomeGuide() {
    try {
        if (localStorage.getItem(WELCOME_GUIDE_SEEN_KEY) === '1') return true;
    } catch {
        // Ignore storage access errors in restricted private contexts
    }
    return document.cookie.split(';').some((c) => c.trim().startsWith('wbs_guide_seen=1'));
}

function markWelcomeGuideSeen() {
    try {
        localStorage.setItem(WELCOME_GUIDE_SEEN_KEY, '1');
    } catch {
        // Ignore storage write errors
    }
    document.cookie = 'wbs_guide_seen=1; Path=/; Max-Age=31536000; SameSite=Lax';
}

function closeWelcomeGuideModal() {
    const modal = document.getElementById('modal-welcome-guide');
    if (modal) modal.classList.remove('active');
}

function initFirstVisitGuideModal() {
    if (hasSeenWelcomeGuide()) return;
    const hash = window.location.hash.substring(1);
    if (hash && hash !== 'home') return;

    const modal = document.getElementById('modal-welcome-guide');
    if (!modal) return;

    // Mark seen immediately on first presentation so page reloads never trigger it again
    markWelcomeGuideSeen();
    setTimeout(() => {
        modal.classList.add('active');
    }, 320);
}

function initHeroOrbit3D() {
    const scene = document.getElementById('orbit-scene');
    const ring = document.getElementById('orbit-ring');
    if (!scene || !ring) return;

    const cards = Array.from(ring.querySelectorAll('.orbit-card'));
    if (cards.length === 0) return;

    let angleOffset = 0.2;
    let isPaused = false;
    let lastTs = 0;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    cards.forEach((card) => {
        card.addEventListener('mouseenter', () => { isPaused = true; });
        card.addEventListener('mouseleave', () => { isPaused = false; });
        card.addEventListener('focusin', () => { isPaused = true; });
        card.addEventListener('focusout', () => { isPaused = false; });
    });

    const renderFrame = (ts) => {
        if (!lastTs) lastTs = ts;
        const dt = Math.min(0.05, (ts - lastTs) / 1000);
        lastTs = ts;

        if (window.innerWidth <= 768) {
            cards.forEach((card) => {
                card.style.transform = '';
                card.style.opacity = '';
                card.style.zIndex = '';
                card.style.filter = '';
            });
            requestAnimationFrame(renderFrame);
            return;
        }

        if (!isPaused && !reducedMotion) {
            angleOffset = (angleOffset + dt * 0.28) % (Math.PI * 2);
        }

        const stageWidth = scene.clientWidth || 720;
        const rx = Math.min(285, Math.max(185, stageWidth * 0.27));
        const ry = 46;
        const total = cards.length;

        cards.forEach((card, i) => {
            const theta = angleOffset + (i * (Math.PI * 2)) / total;
            const cos = Math.cos(theta);
            const sin = Math.sin(theta);

            // Diagonal planetary ring centered around the emblem without overlapping corners
            const x = cos * rx;
            const y = sin * ry - cos * 16 + 10;
            const depth = (sin + 1) / 2; // 0 (back) -> 1 (front)

            const scale = 0.72 + depth * 0.32;
            const opacity = 0.44 + depth * 0.56;
            const blurPx = depth < 0.45 ? ((0.45 - depth) * 3.0).toFixed(2) : '0';
            const zIndex = sin >= 0 ? Math.round(22 + depth * 12) : Math.round(4 + depth * 6);
            const tiltY = (-cos * 14).toFixed(1);

            card.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, ${(sin * 110).toFixed(1)}px) rotateY(${tiltY}deg) scale(${scale.toFixed(3)})`;
            card.style.opacity = opacity.toFixed(3);
            card.style.zIndex = String(zIndex);
            card.style.filter = blurPx === '0' ? 'none' : `blur(${blurPx}px)`;
        });

        requestAnimationFrame(renderFrame);
    };

    requestAnimationFrame(renderFrame);
}

function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').catch((err) => {
            console.warn('Service worker registration skipped:', err.message);
        });
    }
}

function setupPwaInstallPrompt() {
    const headerBtn = document.getElementById('pwa-install-btn');
    const banner = document.getElementById('pwa-install-banner');
    const bannerInstall = document.getElementById('pwa-banner-install');
    const bannerDismiss = document.getElementById('pwa-banner-dismiss');

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        if (headerBtn) headerBtn.classList.remove('hidden');
        if (banner && !sessionStorage.getItem('wbs_pwa_dismissed')) {
            banner.classList.remove('hidden');
        }
    });

    const triggerInstall = async () => {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        if (headerBtn) headerBtn.classList.add('hidden');
        if (banner) banner.classList.add('hidden');
    };

    if (headerBtn) headerBtn.addEventListener('click', triggerInstall);
    if (bannerInstall) bannerInstall.addEventListener('click', triggerInstall);
    if (bannerDismiss) {
        bannerDismiss.addEventListener('click', () => {
            sessionStorage.setItem('wbs_pwa_dismissed', '1');
            if (banner) banner.classList.add('hidden');
        });
    }
}

function bindEventListeners() {
    document.querySelectorAll('[data-nav]').forEach((el) => {
        el.addEventListener('click', (e) => {
            e.preventDefault();
            navigateTo(el.getAttribute('data-nav'));
        });
    });

    document.querySelectorAll('[data-scroll]').forEach((el) => {
        el.addEventListener('click', (e) => {
            e.preventDefault();
            const targetId = el.getAttribute('data-scroll');
            navigateTo('home', true);
            setActiveNavPill(el.id);
            setTimeout(() => {
                const target = document.getElementById(targetId);
                if (target) target.scrollIntoView({ behavior: 'smooth' });
            }, 60);
        });
    });

    window.addEventListener('resize', () => {
        const active = document.querySelector('#main-nav-pill .nav-item.active');
        updateNavPillIndicator(active);
    });

    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(() => {
            const active = document.querySelector('#main-nav-pill .nav-item.active');
            updateNavPillIndicator(active);
        });
    }

    ['nav-admin', 'bnav-admin', 'footer-admin-link'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('click', (e) => {
                e.preventDefault();
                openAdminPortal();
            });
        }
    });

    const toggleAnonim = document.getElementById('toggle-anonim');
    if (toggleAnonim) {
        toggleAnonim.addEventListener('change', (e) => toggleIdentityFields(e.target.checked));
    }

    const reportFileInput = document.getElementById('aduan-bukti');
    if (reportFileInput) reportFileInput.addEventListener('change', handleFileSelect);

    const removeFileBtn = document.getElementById('btn-remove-file');
    if (removeFileBtn) removeFileBtn.addEventListener('click', removeSelectedFile);

    const reportForm = document.getElementById('wbs-report-form');
    if (reportForm) reportForm.addEventListener('submit', handleFormSubmit);

    const trackForm = document.getElementById('track-search-form');
    if (trackForm) trackForm.addEventListener('submit', handleTrackReport);

    const commentForm = document.getElementById('whistleblower-comment-form');
    if (commentForm) commentForm.addEventListener('submit', handleSendWhistleblowerComment);

    const closeSuccessBtn = document.getElementById('btn-close-success');
    if (closeSuccessBtn) closeSuccessBtn.addEventListener('click', closeSuccessModal);

    const tutorialVid = document.getElementById('tutorial-video');
    if (tutorialVid) {
        tutorialVid.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    const watchGuideBtn = document.getElementById('btn-watch-guide');
    if (watchGuideBtn) {
        watchGuideBtn.addEventListener('click', () => {
            markWelcomeGuideSeen();
            closeWelcomeGuideModal();
            navigateTo('guide');
            const vid = document.getElementById('tutorial-video');
            if (vid) {
                vid.play().catch(() => {
                    // User can start playback directly if browser blocks autoplay
                });
            }
        });
    }

    ['btn-skip-guide', 'btn-close-welcome-guide'].forEach((id) => {
        const btn = document.getElementById(id);
        if (btn) {
            btn.addEventListener('click', () => {
                markWelcomeGuideSeen();
                closeWelcomeGuideModal();
            });
        }
    });

    const copyTokenBtn = document.getElementById('btn-copy-token');
    if (copyTokenBtn) copyTokenBtn.addEventListener('click', copyTokenToClipboard);

    const closeLoginBtn = document.getElementById('btn-close-login');
    if (closeLoginBtn) closeLoginBtn.addEventListener('click', closeAdminLoginModal);

    const loginForm = document.getElementById('admin-login-form');
    if (loginForm) loginForm.addEventListener('submit', handleAdminLogin);

    const closeDetailBtn = document.getElementById('btn-close-detail');
    if (closeDetailBtn) closeDetailBtn.addEventListener('click', closeAdminDetailModal);

    const adminFileInput = document.getElementById('admin-response-file');
    if (adminFileInput) adminFileInput.addEventListener('change', handleAdminFileSelect);

    const updateStatusForm = document.getElementById('admin-update-status-form');
    if (updateStatusForm) updateStatusForm.addEventListener('submit', handleAdminUpdateStatus);

    const changePassForm = document.getElementById('admin-change-password-form');
    if (changePassForm) changePassForm.addEventListener('submit', changeAdminPassword);

    const totpSetupBtn = document.getElementById('btn-totp-setup');
    if (totpSetupBtn) totpSetupBtn.addEventListener('click', handleSetupTotp);

    const totpEnableForm = document.getElementById('admin-totp-enable-form');
    if (totpEnableForm) totpEnableForm.addEventListener('submit', handleEnableTotp);

    const totpDisableForm = document.getElementById('admin-totp-disable-form');
    if (totpDisableForm) totpDisableForm.addEventListener('submit', handleDisableTotp);

    const deleteReportBtn = document.getElementById('btn-admin-delete-report');
    if (deleteReportBtn) deleteReportBtn.addEventListener('click', openConfirmDeleteModal);

    const confirmDeleteForm = document.getElementById('admin-confirm-delete-form');
    if (confirmDeleteForm) confirmDeleteForm.addEventListener('submit', handleAdminDeleteReport);

    ['btn-cancel-delete', 'btn-close-confirm-delete'].forEach((id) => {
        const btn = document.getElementById(id);
        if (btn) btn.addEventListener('click', closeConfirmDeleteModal);
    });

    const resetBtn = document.getElementById('btn-reset-mock-data');
    if (resetBtn) resetBtn.addEventListener('click', resetMockData);

    const logoutBtn = document.getElementById('btn-admin-logout');
    if (logoutBtn) logoutBtn.addEventListener('click', logoutAdmin);

    document.querySelectorAll('[data-admin-filter]').forEach((btn) => {
        btn.addEventListener('click', () => filterAdminReports(btn.getAttribute('data-admin-filter')));
    });

    document.querySelectorAll('[data-tab-filter]').forEach((btn) => {
        btn.addEventListener('click', () => filterAdminReports(btn.getAttribute('data-tab-filter')));
    });

    const analyticsNavBtn = document.getElementById('admin-nav-analytics');
    if (analyticsNavBtn) analyticsNavBtn.addEventListener('click', showAdminAnalytics);

    const auditNavBtn = document.getElementById('admin-nav-audit');
    if (auditNavBtn) auditNavBtn.addEventListener('click', showAdminAuditLogs);

    const slaNavBtn = document.getElementById('admin-nav-sla-guide');
    if (slaNavBtn) slaNavBtn.addEventListener('click', showAdminSLAGuide);

    const passNavBtn = document.getElementById('admin-nav-change-password');
    if (passNavBtn) passNavBtn.addEventListener('click', showAdminChangePassword);

    const quickSla = document.getElementById('btn-quick-sla');
    if (quickSla) quickSla.addEventListener('click', showAdminSLAGuide);

    const quickPass = document.getElementById('btn-quick-pass');
    if (quickPass) quickPass.addEventListener('click', showAdminChangePassword);

    const backAnalytics = document.getElementById('btn-back-from-analytics');
    if (backAnalytics) backAnalytics.addEventListener('click', () => filterAdminReports('all'));

    const backAudit = document.getElementById('btn-back-from-audit');
    if (backAudit) backAudit.addEventListener('click', () => filterAdminReports('all'));

    const auditLevelFilter = document.getElementById('audit-level-filter');
    if (auditLevelFilter) {
        auditLevelFilter.addEventListener('change', (e) => {
            currentAuditLevel = e.target.value || 'ALL';
            currentAuditPage = 1;
            fetchAdminAuditLogs(currentAuditPage, currentAuditLevel);
        });
    }

    const auditPaginationEl = document.getElementById('admin-audit-pagination');
    if (auditPaginationEl) {
        auditPaginationEl.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-audit-page]');
            if (!btn || btn.disabled) return;
            const nextPage = parseInt(btn.getAttribute('data-audit-page'), 10);
            if (!Number.isNaN(nextPage) && nextPage >= 1) {
                currentAuditPage = nextPage;
                fetchAdminAuditLogs(currentAuditPage, currentAuditLevel);
            }
        });
    }

    const backSla = document.getElementById('btn-back-from-sla');
    if (backSla) backSla.addEventListener('click', () => filterAdminReports('all'));

    const backPass = document.getElementById('btn-back-from-pass');
    if (backPass) backPass.addEventListener('click', () => filterAdminReports('all'));

    const searchInput = document.getElementById('admin-search-input');
    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            currentAdminPage = 1;
            renderAdminReports(e.target.value);
        });
    }

    const adminPagination = document.getElementById('admin-pagination');
    if (adminPagination) {
        adminPagination.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-admin-page]');
            if (!btn || btn.disabled) return;
            const nextPage = parseInt(btn.getAttribute('data-admin-page'), 10);
            if (!Number.isNaN(nextPage) && nextPage >= 1) {
                currentAdminPage = nextPage;
                const q = document.getElementById('admin-search-input')?.value || '';
                renderAdminReports(q);
            }
        });
    }

    const periodSelect = document.getElementById('admin-chart-period');
    if (periodSelect) {
        periodSelect.addEventListener('change', (e) => renderAdminTrendChart(reports, e.target.value));
    }

    const analyticsPeriodSelect = document.getElementById('analytics-period');
    if (analyticsPeriodSelect) {
        analyticsPeriodSelect.addEventListener('change', () => renderAdminAnalytics(reports));
    }

    const prevPriorityBtn = document.getElementById('priority-prev-btn');
    if (prevPriorityBtn) {
        prevPriorityBtn.addEventListener('click', () => {
            priorityIndex = Math.max(0, priorityIndex - 1);
            renderPriorityCard(reports);
        });
    }

    const nextPriorityBtn = document.getElementById('priority-next-btn');
    if (nextPriorityBtn) {
        nextPriorityBtn.addEventListener('click', () => {
            priorityIndex += 1;
            renderPriorityCard(reports);
        });
    }

    const openPriorityBtn = document.getElementById('priority-open-btn');
    if (openPriorityBtn) {
        openPriorityBtn.addEventListener('click', () => {
            const token = openPriorityBtn.dataset.token;
            if (token) openAdminDetail(token);
        });
    }

    // Event delegation for dynamically rendered "Periksa" buttons in admin list
    const adminBody = document.getElementById('admin-table-body');
    if (adminBody) {
        adminBody.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-open-token]');
            if (btn) openAdminDetail(btn.getAttribute('data-open-token'));
        });
    }

    // Event delegation for encrypted POST-based evidence downloads on #section-track and #modal-admin-detail
    const trackSection = document.getElementById('section-track');
    if (trackSection) {
        trackSection.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-track-evidence]');
            if (!btn) return;
            const tok = btn.getAttribute('data-token');
            const hid = btn.getAttribute('data-history-id');
            const fname = btn.getAttribute('data-filename') || 'lampiran';
            if (tok) downloadEvidenceViaPost('/api/reports/track/evidence', tok, hid ? parseInt(hid, 10) : null, fname, btn, false);
        });
    }

    const detailModal = document.getElementById('modal-admin-detail');
    if (detailModal) {
        detailModal.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-admin-evidence]');
            if (!btn) return;
            const tok = btn.getAttribute('data-token');
            const hid = btn.getAttribute('data-history-id');
            const fname = btn.getAttribute('data-filename') || 'lampiran';
            if (tok) downloadEvidenceViaPost('/api/admin/reports/evidence', tok, hid ? parseInt(hid, 10) : null, fname, btn, true);
        });
    }

    // Close open dialogs on Escape key (accessibility R-26 / R-32)
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeWelcomeGuideModal();
            closeConfirmDeleteModal();
            closeAdminLoginModal();
            closeAdminDetailModal();
            const modalSuccess = document.getElementById('modal-success');
            if (modalSuccess) modalSuccess.classList.remove('active');
        }
    });
}

async function checkAdminSession() {
    try {
        const res = await fetch('/api/auth/config', {
            method: 'GET',
            credentials: 'same-origin'
        });
        if (res.ok) {
            const data = await res.json();
            if (data.success && data.authenticated) {
                isAdminAuthenticated = true;
                adminCsrfToken = data.csrfToken;
                updateAdminUiIdentity(data.username);
                return true;
            }
        }
    } catch {
        // Ignore network errors on initial background session probe
    }
    isAdminAuthenticated = false;
    adminCsrfToken = null;
    return false;
}

function updateAdminUiIdentity(username) {
    const navAdmin = document.getElementById('nav-admin');
    if (navAdmin) {
        const span = navAdmin.querySelector('span');
        if (span) span.textContent = isAdminAuthenticated ? 'Dashboard Admin' : 'Admin Area';
    }
    const chipName = document.getElementById('admin-chip-username');
    const avatarInitial = document.getElementById('admin-avatar-initial');
    if (username && chipName) chipName.textContent = username;
    if (username && avatarInitial) avatarInitial.textContent = username.charAt(0).toUpperCase();
}

function updateNavPillIndicator(activeEl) {
    const pill = document.getElementById('main-nav-pill');
    const indicator = document.getElementById('nav-pill-indicator');
    if (!pill || !indicator) return;

    if (!activeEl || !pill.contains(activeEl) || pill.offsetParent === null) {
        indicator.style.opacity = '0';
        return;
    }

    const left = activeEl.offsetLeft;
    const width = activeEl.offsetWidth;
    indicator.style.width = `${width}px`;
    indicator.style.transform = `translate3d(${left}px, 0, 0)`;
    indicator.style.opacity = '1';
}

function setActiveNavPill(navId) {
    document.querySelectorAll('.nav-item').forEach((item) => item.classList.remove('active'));
    const activeNav = navId ? document.getElementById(navId) : null;
    if (activeNav) activeNav.classList.add('active');
    updateNavPillIndicator(activeNav);
}

function navigateTo(sectionId, keepCustomNav = false) {
    resetTrackingPage();

    if (sectionId !== 'guide') {
        const vid = document.getElementById('tutorial-video');
        if (vid && !vid.paused) vid.pause();
    }

    document.querySelectorAll('.app-section').forEach((sec) => {
        sec.classList.remove('active-section');
    });

    const target = document.getElementById(`section-${sectionId}`);
    if (target) {
        target.classList.add('active-section');
        if (!keepCustomNav) {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    }

    if (!keepCustomNav) {
        setActiveNavPill(`nav-${sectionId}`);
    }

    document.querySelectorAll('.bottom-nav-btn').forEach((btn) => btn.classList.remove('active'));
    const activeBottom = document.getElementById(`bnav-${sectionId}`);
    if (activeBottom) activeBottom.classList.add('active');

    const mainEl = document.getElementById('main-content');
    if (mainEl) {
        mainEl.classList.toggle('admin-mode', sectionId === 'admin');
    }

    if (sectionId === 'home' || sectionId === 'stats') {
        updateHomeStats();
    }

    window.location.hash = sectionId;
}

function handleHashRouting() {
    const hash = window.location.hash.substring(1);
    const valid = ['home', 'guide', 'stats', 'report', 'track', 'admin'];
    if (valid.includes(hash)) {
        if (hash === 'admin') {
            if (isAdminAuthenticated) {
                navigateTo('admin');
                fetchAdminReports();
            } else {
                navigateTo('home');
            }
        } else {
            navigateTo(hash);
        }
    } else {
        navigateTo('home');
    }
}

function resetTrackingPage() {
    const input = document.getElementById('track-token-input');
    if (input) input.value = '';
    const results = document.getElementById('track-results-container');
    if (results) results.classList.add('hidden');
    const errorMsg = document.getElementById('track-error-msg');
    if (errorMsg) errorMsg.classList.add('hidden');
    const loadingMsg = document.getElementById('track-loading-msg');
    if (loadingMsg) loadingMsg.classList.add('hidden');
    const commentInput = document.getElementById('comment-message-input');
    if (commentInput) commentInput.value = '';
}

function toggleIdentityFields(isAnonim) {
    const container = document.getElementById('identity-fields-container');
    const fields = ['pelapor-nama', 'pelapor-nik', 'pelapor-email', 'pelapor-hp'].map((id) => document.getElementById(id));
    if (!container) return;

    if (isAnonim) {
        container.classList.add('hidden');
        fields.forEach((el) => {
            if (el) {
                el.required = false;
                el.value = '';
            }
        });
    } else {
        container.classList.remove('hidden');
        fields.forEach((el) => {
            if (el) el.required = true;
        });
    }
}

function handleFileSelect(event) {
    const file = event.target.files[0];
    if (!file) return;
    const ext = file.name.split('.').pop().toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
        showReportError('Format berkas tidak diizinkan. Gunakan PDF, JPG, JPEG, PNG, MP4, MOV, atau HEIC.');
        event.target.value = '';
        return;
    }
    if (file.size > MAX_FILE_BYTES) {
        showReportError('Ukuran berkas melebihi batas maksimal 5 MB.');
        event.target.value = '';
        return;
    }
    hideReportError();
    selectedFileName = file.name;
    const reader = new FileReader();
    reader.onload = (e) => {
        selectedFileBase64 = e.target.result;
        const display = document.getElementById('selected-file-display');
        const nameSpan = document.getElementById('selected-file-name');
        if (nameSpan) nameSpan.textContent = file.name;
        if (display) display.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
}

function removeSelectedFile(event) {
    if (event) {
        event.preventDefault();
        event.stopPropagation();
    }
    const input = document.getElementById('aduan-bukti');
    if (input) input.value = '';
    selectedFileBase64 = null;
    selectedFileName = '';
    const display = document.getElementById('selected-file-display');
    if (display) display.classList.add('hidden');
}

function handleAdminFileSelect(event) {
    const file = event.target.files[0];
    if (!file) return;
    const ext = file.name.split('.').pop().toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
        alert('Format berkas tidak diizinkan. Gunakan PDF, JPG, JPEG, PNG, MP4, MOV, atau HEIC.');
        event.target.value = '';
        return;
    }
    if (file.size > MAX_FILE_BYTES) {
        alert('Ukuran berkas melebihi batas maksimal 5 MB.');
        event.target.value = '';
        return;
    }
    adminSelectedFileName = file.name;
    const reader = new FileReader();
    reader.onload = (e) => {
        adminSelectedFileBase64 = e.target.result;
    };
    reader.readAsDataURL(file);
}

function showReportError(msg) {
    const box = document.getElementById('report-form-error');
    if (box) {
        box.textContent = msg;
        box.classList.remove('hidden');
    }
}

function hideReportError() {
    const box = document.getElementById('report-form-error');
    if (box) box.classList.add('hidden');
}

function handleFormSubmit(event) {
    event.preventDefault();
    hideReportError();

    const submitBtn = document.getElementById('btn-submit-report');
    const isAnonim = document.getElementById('toggle-anonim').checked;

    const payload = {
        isAnonim,
        category: document.getElementById('aduan-kategori').value,
        title: document.getElementById('aduan-judul').value.trim(),
        incidentDate: document.getElementById('aduan-tanggal').value,
        location: document.getElementById('aduan-lokasi').value.trim(),
        description: document.getElementById('aduan-deskripsi').value.trim(),
        fileName: selectedFileName,
        fileData: selectedFileBase64,
        hpField: document.getElementById('aduan-hp-check')?.value || ''
    };

    if (!isAnonim) {
        payload.reporterName = document.getElementById('pelapor-nama').value.trim();
        payload.reporterNik = document.getElementById('pelapor-nik').value.trim();
        payload.reporterEmail = document.getElementById('pelapor-email').value.trim();
        payload.reporterHp = document.getElementById('pelapor-hp').value.trim();
    }

    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Mengirim Pengaduan...';
    }

    fetch('/api/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) {
                throw new Error(data.message || 'Gagal mengirim pengaduan.');
            }
            return data;
        })
        .then((data) => {
            document.getElementById('wbs-report-form').reset();
            toggleIdentityFields(true);
            removeSelectedFile();
            document.getElementById('success-token-val').textContent = data.token;
            document.getElementById('modal-success').classList.add('active');
        })
        .catch((err) => {
            showReportError(err.message);
        })
        .finally(() => {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Kirim Pengaduan';
            }
        });
}

function closeSuccessModal() {
    document.getElementById('modal-success').classList.remove('active');
    const token = document.getElementById('success-token-val').textContent;
    document.getElementById('track-token-input').value = token;
    navigateTo('track');
    searchReport(token);
}

function copyTokenToClipboard() {
    const tokenText = document.getElementById('success-token-val').textContent;
    navigator.clipboard.writeText(tokenText).then(() => {
        const msg = document.getElementById('copy-status-msg');
        if (msg) {
            msg.classList.remove('hidden');
            setTimeout(() => msg.classList.add('hidden'), 2200);
        }
    });
}

function handleTrackReport(event) {
    event.preventDefault();
    const token = document.getElementById('track-token-input').value.trim();
    if (token) searchReport(token);
}

function searchReport(token) {
    const errorMsg = document.getElementById('track-error-msg');
    const loadingMsg = document.getElementById('track-loading-msg');
    const resultsContainer = document.getElementById('track-results-container');

    if (errorMsg) errorMsg.classList.add('hidden');
    if (loadingMsg) loadingMsg.classList.remove('hidden');

    fetch('/api/reports/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success || !data.report) {
                throw new Error(data.message || 'Token aduan tidak ditemukan.');
            }
            return data.report;
        })
        .then((report) => {
            resultsContainer.classList.remove('hidden');

            document.getElementById('display-token').textContent = report.token;
            document.getElementById('display-judul').textContent = report.title;
            document.getElementById('display-kategori').textContent = report.category;
            document.getElementById('display-tanggal-masuk').textContent = formatDate(report.dateSubmitted);
            document.getElementById('display-tanggal-kejadian').textContent = formatDate(report.incidentDate);
            document.getElementById('display-lokasi').textContent = report.location;
            document.getElementById('display-deskripsi').textContent = report.description;

            const fileContainer = document.getElementById('display-bukti-link');
            fileContainer.textContent = '';
            if (report.fileName && report.hasFile) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'evidence-download-link';
                btn.setAttribute('data-track-evidence', '1');
                btn.setAttribute('data-token', report.token);
                btn.setAttribute('data-filename', report.fileName);
                btn.textContent = `Unduh Bukti: ${report.fileName}`;
                fileContainer.appendChild(btn);
            } else {
                fileContainer.textContent = 'Tidak ada bukti file dilampirkan.';
            }

            const reporterNameField = document.getElementById('display-pelapor-nama');
            reporterNameField.textContent = report.isAnonim ? 'Anonim (Kerahasiaan Dijamin)' : report.reporterName;

            const badge = document.getElementById('display-status-badge');
            badge.textContent = report.status;
            badge.className = `status-badge ${report.status.toLowerCase()}`;

            updateTimelineSteppers(report);
            renderTrackingComments(report);
            document.getElementById('comment-report-token').value = report.token;
        })
        .catch((err) => {
            if (errorMsg) {
                errorMsg.textContent = err.message;
                errorMsg.classList.remove('hidden');
            }
            if (resultsContainer) resultsContainer.classList.add('hidden');
        })
        .finally(() => {
            if (loadingMsg) loadingMsg.classList.add('hidden');
        });
}

function escapeHTML(str) {
    if (typeof str !== 'string') return str;
    return str.replace(/[&<>'"]/g, (tag) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&#39;',
        '"': '&quot;'
    }[tag] || tag));
}

function formatDate(isoString) {
    if (!isoString) return '-';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return isoString;
    return d.toLocaleDateString('id-ID', { year: 'numeric', month: 'short', day: 'numeric' });
}

// Hari Libur Nasional Indonesia (2025-2027) agar perhitungan hari kerja SLA lebih akurat
const INDONESIAN_HOLIDAYS = new Set([
    '2025-01-01', '2025-01-27', '2025-01-29', '2025-03-29', '2025-03-31',
    '2025-04-01', '2025-04-18', '2025-05-01', '2025-05-12', '2025-05-29',
    '2025-06-01', '2025-06-06', '2025-06-27', '2025-08-17', '2025-09-05', '2025-12-25',
    '2026-01-01', '2026-01-16', '2026-02-17', '2026-03-19', '2026-03-20',
    '2026-03-21', '2026-04-03', '2026-04-05', '2026-05-01', '2026-05-14',
    '2026-05-27', '2026-05-31', '2026-06-01', '2026-06-16', '2026-08-17',
    '2026-08-25', '2026-12-25',
    '2027-01-01', '2027-05-01', '2027-06-01', '2027-08-17', '2027-12-25'
]);

function toLocalDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function isWorkingDay(date) {
    const day = date.getDay();
    return day !== 0 && day !== 6 && !INDONESIAN_HOLIDAYS.has(toLocalDateKey(date));
}

function normalizeWorkingStart(date) {
    const cur = new Date(date);
    while (!isWorkingDay(cur)) {
        cur.setDate(cur.getDate() + 1);
    }
    return cur;
}

function addWorkingDays(startDate, days) {
    const result = normalizeWorkingStart(startDate);
    let added = 0;
    while (added < days) {
        result.setDate(result.getDate() + 1);
        if (isWorkingDay(result)) added++;
    }
    return result;
}

function getWorkingDaysDiff(startDate, endDate) {
    const start = new Date(startDate);
    start.setHours(0, 0, 0, 0);
    const end = new Date(endDate);
    end.setHours(0, 0, 0, 0);
    if (start.getTime() === end.getTime()) return 0;

    let count = 0;
    const isFuture = end > start;
    const cur = new Date(start);
    while (isFuture ? cur < end : cur > end) {
        cur.setDate(cur.getDate() + (isFuture ? 1 : -1));
        if (isWorkingDay(cur)) count += isFuture ? 1 : -1;
    }
    return count;
}

function findLatestHistoryEntry(history, status) {
    if (!Array.isArray(history) || history.length === 0) return null;
    for (let i = history.length - 1; i >= 0; i--) {
        if (history[i] && history[i].status === status) return history[i];
    }
    return null;
}

function calculateSLA(report) {
    const status = report.status;
    const history = report.history || [];

    if (status === 'Selesai' || status === 'Ditolak') {
        const closeEntry = findLatestHistoryEntry(history, status);
        const procEntry = findLatestHistoryEntry(history, 'Ditindaklanjuti');
        const verEntry = findLatestHistoryEntry(history, 'Diverifikasi');

        let stageStart = new Date(report.dateSubmitted);
        let targetDays = 1;
        if (procEntry) {
            stageStart = new Date(procEntry.date);
            targetDays = 14;
        } else if (verEntry) {
            stageStart = new Date(verEntry.date);
            targetDays = 6;
        }

        const stageDeadline = addWorkingDays(stageStart, targetDays);
        const closedAt = closeEntry ? new Date(closeEntry.date) : new Date();
        const closeDiff = getWorkingDaysDiff(closedAt, stageDeadline);
        const wasOverdue = closeDiff < 0;

        if (status === 'Selesai') {
            return {
                text: wasOverdue ? 'Selesai (Lewat SLA)' : 'Selesai (Tepat SLA)',
                class: wasOverdue ? 'sla-completed sla-closed-late' : 'sla-completed',
                deadline: stageDeadline,
                diffDays: closeDiff,
                wasOverdue
            };
        }
        return {
            text: wasOverdue ? 'Ditutup (Lewat SLA)' : 'Ditutup (Tepat SLA)',
            class: wasOverdue ? 'sla-closed sla-closed-late' : 'sla-closed',
            deadline: stageDeadline,
            diffDays: closeDiff,
            wasOverdue
        };
    }

    let startDate = new Date(report.dateSubmitted);
    let targetDays = 1;

    if (status === 'Diverifikasi') {
        const entry = findLatestHistoryEntry(history, 'Diverifikasi');
        if (entry) startDate = new Date(entry.date);
        targetDays = 6;
    } else if (status === 'Ditindaklanjuti') {
        const entry = findLatestHistoryEntry(history, 'Ditindaklanjuti');
        if (entry) startDate = new Date(entry.date);
        targetDays = 14;
    }

    const deadline = addWorkingDays(startDate, targetDays);
    const diff = getWorkingDaysDiff(new Date(), deadline);

    if (diff < 0) {
        return { text: `Telat ${Math.abs(diff)} hr`, class: 'sla-overdue', deadline, diffDays: diff, wasOverdue: true };
    }
    if (diff === 0) {
        return { text: 'Jatuh Tempo', class: 'sla-warning', deadline, diffDays: 0, wasOverdue: false };
    }
    return { text: `Sisa ${diff} hr`, class: 'sla-safe', deadline, diffDays: diff, wasOverdue: false };
}

function updateTimelineSteppers(report) {
    const steps = ['diajukan', 'diverifikasi', 'ditindaklanjuti', 'selesai'];
    const statusIdx = {
        Diajukan: 0,
        Diverifikasi: 1,
        Ditindaklanjuti: 2,
        Selesai: 3,
        Ditolak: 3
    }[report.status] ?? 0;

    steps.forEach((step, idx) => {
        const el = document.getElementById(`step-${step}`);
        const dateEl = document.getElementById(`date-${step}`);
        if (!el) return;
        el.classList.remove('active', 'completed');

        if (idx < statusIdx) {
            el.classList.add('completed');
        } else if (idx === statusIdx) {
            el.classList.add(report.status === 'Selesai' ? 'completed' : 'active');
        }

        const hist = (report.history || []).find((h) => h.status.toLowerCase() === step);
        if (dateEl) {
            dateEl.textContent = hist ? formatDate(hist.date) : (idx === 0 ? formatDate(report.dateSubmitted) : '-');
        }
    });
}

function renderTrackingComments(report) {
    const list = document.getElementById('track-response-list');
    list.textContent = '';
    const notes = (report.history || []).filter((h) => h.note && h.note.trim() !== '');
    if (notes.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'response-empty';
        empty.textContent = 'Belum ada catatan penanganan dari Inspektorat.';
        list.appendChild(empty);
        return;
    }

    notes.forEach((item) => {
        const div = document.createElement('div');
        div.className = `response-item ${item.isUserMsg ? 'user-msg' : 'admin-msg'}`;

        const meta = document.createElement('div');
        meta.className = 'response-meta';
        const sender = document.createElement('span');
        sender.textContent = item.isUserMsg ? 'Pelapor (Informasi Tambahan)' : 'Inspektorat Kota Padang';
        const dt = document.createElement('span');
        dt.textContent = formatDate(item.date);
        meta.append(sender, dt);

        const text = document.createElement('div');
        text.className = 'response-text';
        text.textContent = item.note;

        div.append(meta, text);

        if (item.fileName && item.hasFile && item.id) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'comment-attachment';
            btn.setAttribute('data-track-evidence', '1');
            btn.setAttribute('data-token', report.token);
            btn.setAttribute('data-history-id', String(item.id));
            btn.setAttribute('data-filename', item.fileName);
            btn.textContent = `Unduh Lampiran: ${item.fileName}`;
            div.appendChild(btn);
        }

        list.appendChild(div);
    });
}

async function downloadEvidenceViaPost(endpoint, token, historyId, fileName, btn, withCsrf) {
    if (btn) btn.disabled = true;
    try {
        const headers = { 'Content-Type': 'application/json' };
        if (withCsrf) headers['X-CSRF-Token'] = adminCsrfToken || '';
        const res = await fetch(endpoint, {
            method: 'POST',
            credentials: 'same-origin',
            headers,
            body: JSON.stringify({ token, historyId: historyId || undefined })
        });
        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.message || 'Gagal mengunduh lampiran.');
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
        alert(err.message);
    } finally {
        if (btn) btn.disabled = false;
    }
}

function handleSendWhistleblowerComment(event) {
    event.preventDefault();
    const token = document.getElementById('comment-report-token').value;
    const msgInput = document.getElementById('comment-message-input');
    const btn = document.getElementById('btn-send-comment');
    const msg = msgInput.value.trim();
    if (!msg) return;

    if (btn) btn.disabled = true;

    fetch('/api/reports/comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, note: msg })
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal mengirim pesan');
            msgInput.value = '';
            searchReport(token);
        })
        .catch((err) => alert(`Gagal mengirim pesan tambahan: ${err.message}`))
        .finally(() => {
            if (btn) btn.disabled = false;
        });
}

async function openAdminPortal() {
    if (isAdminAuthenticated) {
        navigateTo('admin');
        fetchAdminReports();
        return;
    }

    const valid = await checkAdminSession();
    if (valid) {
        navigateTo('admin');
        fetchAdminReports();
        return;
    }

    const totpGroup = document.getElementById('login-totp-group');
    const errorMsg = document.getElementById('login-error-msg');
    if (errorMsg) errorMsg.classList.add('hidden');
    document.getElementById('admin-login-form').reset();

    try {
        const cfgRes = await fetch('/api/auth/config');
        const cfg = await cfgRes.json();
        if (totpGroup) {
            totpGroup.classList.toggle('hidden', !cfg.mfaEnabled);
        }
    } catch {
        if (totpGroup) totpGroup.classList.add('hidden');
    }

    document.getElementById('modal-admin-login').classList.add('active');
    const usernameInput = document.getElementById('admin-username');
    if (usernameInput) usernameInput.focus();
}

function closeAdminLoginModal() {
    document.getElementById('modal-admin-login').classList.remove('active');
}

function handleAdminLogin(event) {
    event.preventDefault();
    const username = document.getElementById('admin-username').value.trim();
    const password = document.getElementById('admin-password').value;
    const totpCode = document.getElementById('admin-totp').value.trim();
    const errorMsg = document.getElementById('login-error-msg');
    const submitBtn = document.getElementById('login-submit-btn');
    const totpGroup = document.getElementById('login-totp-group');

    errorMsg.classList.add('hidden');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Memverifikasi...';

    fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, totpCode: totpCode || undefined })
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (data.mfaRequired && totpGroup) {
                totpGroup.classList.remove('hidden');
            }
            if (!res.ok || !data.success) {
                throw new Error(data.message || 'Username atau password salah.');
            }
            return data;
        })
        .then((data) => {
            isAdminAuthenticated = true;
            adminCsrfToken = data.csrfToken;
            updateAdminUiIdentity(username);
            closeAdminLoginModal();
            navigateTo('admin');
            fetchAdminReports();
        })
        .catch((err) => {
            errorMsg.textContent = err.message;
            errorMsg.classList.remove('hidden');
        })
        .finally(() => {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Masuk Dashboard';
        });
}

function changeAdminPassword(event) {
    event.preventDefault();
    const currentPassword = document.getElementById('change-pass-current').value;
    const newPassword = document.getElementById('change-pass-new').value;
    const confirmPassword = document.getElementById('change-pass-confirm').value;
    const feedback = document.getElementById('change-pass-feedback');

    const showFeedback = (msg, isErr) => {
        feedback.textContent = msg;
        feedback.className = `form-alert ${isErr ? 'error' : 'success'}`;
        feedback.classList.remove('hidden');
    };

    if (newPassword !== confirmPassword) {
        return showFeedback('Password baru dan konfirmasi tidak cocok.', true);
    }
    const complexityRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{12,64}$/;
    if (!complexityRegex.test(newPassword)) {
        return showFeedback('Password minimal 12 karakter dengan huruf besar, huruf kecil, angka, dan simbol.', true);
    }

    fetch('/api/admin/change-password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': adminCsrfToken || ''
        },
        body: JSON.stringify({ currentPassword, newPassword })
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal mengubah password');
            return data;
        })
        .then((data) => {
            isAdminAuthenticated = false;
            adminCsrfToken = null;
            updateAdminUiIdentity('');
            alert(data.message);
            navigateTo('home');
        })
        .catch((err) => showFeedback(err.message, true));
}

function logoutAdmin() {
    fetch('/api/admin/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': adminCsrfToken || ''
        }
    }).finally(() => {
        isAdminAuthenticated = false;
        adminCsrfToken = null;
        reports = [];
        updateAdminUiIdentity('');
        navigateTo('home');
    });
}

function fetchAdminReports() {
    const loadingEl = document.getElementById('admin-loading-state');
    const errorEl = document.getElementById('admin-error-state');
    if (loadingEl) loadingEl.classList.remove('hidden');
    if (errorEl) errorEl.classList.add('hidden');

    fetch('/api/admin/reports', {
        method: 'GET',
        credentials: 'same-origin'
    })
        .then(async (res) => {
            if (res.status === 401 || res.status === 403) {
                isAdminAuthenticated = false;
                adminCsrfToken = null;
                updateAdminUiIdentity('');
                navigateTo('home');
                throw new Error('Sesi telah berakhir. Silakan login kembali.');
            }
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal memuat laporan.');
            return data;
        })
        .then((data) => {
            reports = data.reports || [];
            updateAdminStats();
            renderSLADashboard(reports);
            renderPriorityCard(reports);
            renderAdminReports(document.getElementById('admin-search-input')?.value || '');
            const period = document.getElementById('admin-chart-period')?.value || '7d';
            renderAdminTrendChart(reports, period);
            renderAdminAnalytics(reports);
        })
        .catch((err) => {
            if (errorEl) {
                errorEl.textContent = err.message;
                errorEl.classList.remove('hidden');
            }
        })
        .finally(() => {
            if (loadingEl) loadingEl.classList.add('hidden');
        });
}

function renderSLADashboard(reportsList) {
    if (!reportsList || reportsList.length === 0) {
        document.getElementById('sla-compliance-rate').textContent = '100%';
        document.getElementById('sla-stat-safe').textContent = '0';
        document.getElementById('sla-stat-warning').textContent = '0';
        document.getElementById('sla-stat-overdue').textContent = '0';
        return;
    }

    let safeCount = 0;
    let warningCount = 0;
    let overdueCount = 0;

    reportsList.forEach((report) => {
        const sla = calculateSLA(report);
        if (sla.wasOverdue) {
            overdueCount++;
        } else if (sla.class === 'sla-warning') {
            warningCount++;
        } else {
            safeCount++;
        }
    });

    const rate = Math.round(((safeCount + warningCount) / reportsList.length) * 100);
    document.getElementById('sla-compliance-rate').textContent = `${rate}%`;
    document.getElementById('sla-stat-safe').textContent = safeCount;
    document.getElementById('sla-stat-warning').textContent = warningCount;
    document.getElementById('sla-stat-overdue').textContent = overdueCount;
}

function updateAdminStats() {
    const total = reports.length;
    const pending = reports.filter((r) => r.status === 'Diajukan').length;
    const verified = reports.filter((r) => r.status === 'Diverifikasi').length;
    const process = reports.filter((r) => r.status === 'Ditindaklanjuti').length;
    const resolved = reports.filter((r) => r.status === 'Selesai').length;
    const rejected = reports.filter((r) => r.status === 'Ditolak').length;

    document.getElementById('admin-stat-total').textContent = total;
    document.getElementById('admin-stat-pending').textContent = pending;
    document.getElementById('admin-stat-process').textContent = process;
    document.getElementById('admin-stat-resolved').textContent = resolved;

    document.getElementById('admin-badge-all').textContent = total;
    document.getElementById('admin-badge-diajukan').textContent = pending;
    document.getElementById('admin-badge-diverifikasi').textContent = verified;
    document.getElementById('admin-badge-ditindaklanjuti').textContent = process;
    document.getElementById('admin-badge-selesai').textContent = resolved;
    document.getElementById('admin-badge-ditolak').textContent = rejected;
}

function renderPriorityCard(reportsList) {
    const active = (reportsList || [])
        .filter((r) => r.status !== 'Selesai' && r.status !== 'Ditolak')
        .map((report) => ({ report, sla: calculateSLA(report) }))
        .sort((a, b) => {
            if (a.sla.diffDays !== b.sla.diffDays) return a.sla.diffDays - b.sla.diffDays;
            return new Date(a.report.dateSubmitted) - new Date(b.report.dateSubmitted);
        });
    const titleEl = document.getElementById('priority-title');
    const subEl = document.getElementById('priority-sub');
    const catEl = document.getElementById('priority-cat-short');
    const openBtn = document.getElementById('priority-open-btn');

    if (active.length === 0) {
        titleEl.textContent = 'Semua aduan aktif telah tertangani';
        subEl.textContent = 'Tidak ada laporan menunggu verifikasi saat ini.';
        catEl.textContent = 'OK';
        openBtn.disabled = true;
        delete openBtn.dataset.token;
        return;
    }

    const idx = priorityIndex % active.length;
    const { report: item, sla } = active[idx];
    catEl.textContent = item.category.slice(0, 4).toUpperCase();
    titleEl.textContent = item.title;
    subEl.textContent = `${item.location} | ${item.status} (${sla.text})`;
    openBtn.disabled = false;
    openBtn.dataset.token = item.token;
}

function buildTrendBuckets(reportsList, period) {
    const now = new Date();
    const buckets = [];

    if (period === '6m') {
        for (let i = 5; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            const label = d.toLocaleDateString('id-ID', { month: 'short' });
            const count = (reportsList || []).filter((r) => {
                const rd = new Date(r.dateSubmitted);
                return rd.getFullYear() === d.getFullYear() && rd.getMonth() === d.getMonth();
            }).length;
            buckets.push({ label, count });
        }
    } else if (period === '30d') {
        for (let i = 29; i >= 0; i--) {
            const d = new Date(now);
            d.setDate(now.getDate() - i);
            const key = toLocalDateKey(d);
            const label = (i % 5 === 0 || i === 0) ? d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }) : '';
            const count = (reportsList || []).filter((r) => (r.dateSubmitted || '').slice(0, 10) === key).length;
            buckets.push({ label, count });
        }
    } else {
        for (let i = 6; i >= 0; i--) {
            const d = new Date(now);
            d.setDate(now.getDate() - i);
            const key = toLocalDateKey(d);
            const label = d.toLocaleDateString('id-ID', { weekday: 'short' });
            const count = (reportsList || []).filter((r) => (r.dateSubmitted || '').slice(0, 10) === key).length;
            buckets.push({ label, count });
        }
    }
    return buckets;
}

function renderAdminTrendChart(reportsList, period) {
    const container = document.getElementById('admin-trend-chart');
    const questionEl = document.getElementById('chart-question-label');
    if (!container) return;

    if (questionEl) {
        questionEl.textContent = period === '6m'
            ? 'Jumlah laporan masuk 6 bulan terakhir'
            : 'Jumlah laporan masuk 7 hari terakhir';
    }
    const buckets = buildTrendBuckets(reportsList, period);

    const width = 420;
    const height = 160;
    const padX = 28;
    const padY = 26;
    const maxVal = Math.max(4, ...buckets.map((b) => b.count));

    const points = buckets.map((b, i) => {
        const x = padX + (i * (width - padX * 2)) / Math.max(1, buckets.length - 1);
        const y = height - padY - ((b.count / maxVal) * (height - padY * 2));
        return { x, y, ...b };
    });

    const pathD = points.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');

    const gridLines = [0, 0.5, 1].map((ratio) => {
        const y = (height - padY - ratio * (height - padY * 2)).toFixed(1);
        return `<line x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}" stroke="#E4E4E7" stroke-width="1" />`;
    }).join('');

    const dotsAndLabels = points.map((p) => `
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.5" fill="#111111" stroke="#FFFFFF" stroke-width="2" />
        <text x="${p.x.toFixed(1)}" y="${(p.y - 10).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="700" fill="#111111">${p.count}</text>
        <text x="${p.x.toFixed(1)}" y="${height - 6}" text-anchor="middle" font-size="10" fill="#52525B">${escapeHTML(p.label)}</text>
    `).join('');

    container.innerHTML = `
        <svg viewBox="0 0 ${width} ${height}" width="100%" height="160" role="img" aria-label="Grafik garis jumlah laporan masuk">
            ${gridLines}
            <path d="${pathD}" fill="none" stroke="#111111" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
            ${dotsAndLabels}
        </svg>
    `;
}

function filterAdminReports(status) {
    currentAdminFilter = status;
    currentAdminPage = 1;
    showAdminDashboard();

    document.querySelectorAll('.admin-nav-item').forEach((it) => it.classList.remove('active'));
    const mapId = {
        all: 'admin-filter-all',
        Diajukan: 'admin-filter-diajukan',
        Diverifikasi: 'admin-filter-diverifikasi',
        Ditindaklanjuti: 'admin-filter-ditindaklanjuti',
        Selesai: 'admin-filter-selesai',
        Ditolak: 'admin-filter-ditolak'
    };
    const activeSidebar = document.getElementById(mapId[status]);
    if (activeSidebar) activeSidebar.classList.add('active');

    document.querySelectorAll('.admin-tab').forEach((tab) => {
        tab.classList.toggle('active', tab.getAttribute('data-tab-filter') === status);
    });

    const query = document.getElementById('admin-search-input')?.value || '';
    renderAdminReports(query);
}

function hideAllAdminSubviews() {
    document.getElementById('admin-main-view')?.classList.add('hidden');
    document.getElementById('admin-analytics-view')?.classList.add('hidden');
    document.getElementById('admin-audit-view')?.classList.add('hidden');
    document.getElementById('admin-sla-guide')?.classList.add('hidden');
    document.getElementById('admin-change-password-section')?.classList.add('hidden');
}

function showAdminAnalytics() {
    document.querySelectorAll('.admin-nav-item').forEach((it) => it.classList.remove('active'));
    document.getElementById('admin-nav-analytics')?.classList.add('active');
    hideAllAdminSubviews();
    document.getElementById('admin-analytics-view')?.classList.remove('hidden');
    renderAdminAnalytics(reports);
}

function showAdminAuditLogs() {
    document.querySelectorAll('.admin-nav-item').forEach((it) => it.classList.remove('active'));
    document.getElementById('admin-nav-audit')?.classList.add('active');
    hideAllAdminSubviews();
    document.getElementById('admin-audit-view')?.classList.remove('hidden');
    currentAuditPage = 1;
    fetchAdminAuditLogs(currentAuditPage, currentAuditLevel);
}

function fetchAdminAuditLogs(page = 1, level = 'ALL') {
    const loadingEl = document.getElementById('admin-audit-loading');
    const listEl = document.getElementById('admin-audit-list');
    const paginationEl = document.getElementById('admin-audit-pagination');
    if (loadingEl) loadingEl.classList.remove('hidden');
    if (listEl) listEl.textContent = '';
    if (paginationEl) paginationEl.classList.add('hidden');

    fetch(`/api/admin/audit-logs?page=${encodeURIComponent(page)}&limit=${AUDIT_PAGE_SIZE}&level=${encodeURIComponent(level)}`, {
        method: 'GET',
        credentials: 'same-origin'
    })
        .then(async (res) => {
            if (res.status === 401 || res.status === 403) {
                isAdminAuthenticated = false;
                adminCsrfToken = null;
                updateAdminUiIdentity('');
                navigateTo('home');
                throw new Error('Sesi berakhir. Silakan login kembali.');
            }
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal memuat audit trail');
            return data;
        })
        .then((data) => {
            renderAuditLogs(data.logs || [], data.total || 0, data.page || 1, data.totalPages || 1);
        })
        .catch((err) => {
            if (listEl) {
                const box = document.createElement('div');
                box.className = 'admin-state-box error';
                box.textContent = err.message;
                listEl.appendChild(box);
            }
        })
        .finally(() => {
            if (loadingEl) loadingEl.classList.add('hidden');
        });
}

function renderAuditLogs(logs, total, page, totalPages) {
    const listEl = document.getElementById('admin-audit-list');
    const paginationEl = document.getElementById('admin-audit-pagination');
    if (!listEl) return;
    listEl.textContent = '';

    if (!logs || logs.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'admin-state-box';
        empty.textContent = 'Belum ada catatan log pada filter level ini.';
        listEl.appendChild(empty);
        if (paginationEl) paginationEl.classList.add('hidden');
        return;
    }

    logs.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'audit-log-row';

        const top = document.createElement('div');
        top.className = 'audit-log-top';

        const badge = document.createElement('span');
        const lvl = String(item.level || 'INFO').toUpperCase();
        badge.className = `audit-level-badge lvl-${lvl.toLowerCase()}`;
        badge.textContent = lvl;

        const actionSpan = document.createElement('span');
        actionSpan.className = 'audit-action-tag';
        actionSpan.textContent = item.action || 'EVENT';

        const actorSpan = document.createElement('span');
        actorSpan.className = 'audit-actor-tag';
        actorSpan.textContent = `Aktor: ${item.actor || 'system'}`;

        const timeSpan = document.createElement('span');
        timeSpan.className = 'audit-time-tag';
        timeSpan.textContent = new Date(item.created_at).toLocaleString('id-ID', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });

        top.append(badge, actionSpan, actorSpan, timeSpan);

        const msg = document.createElement('p');
        msg.className = 'audit-log-msg';
        msg.textContent = item.message || '-';

        row.append(top, msg);
        listEl.appendChild(row);
    });

    if (paginationEl) {
        paginationEl.textContent = '';
        const start = (page - 1) * AUDIT_PAGE_SIZE + 1;
        const end = Math.min(total, start + logs.length - 1);

        const info = document.createElement('span');
        info.className = 'pagination-info';
        info.textContent = `Menampilkan ${start}–${end} dari ${total} log (Hal. ${page}/${totalPages})`;

        const controls = document.createElement('div');
        controls.className = 'pagination-controls';

        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'page-btn page-nav';
        prevBtn.setAttribute('data-audit-page', String(page - 1));
        prevBtn.disabled = page <= 1;
        prevBtn.textContent = '← Sebelumnya';
        controls.appendChild(prevBtn);

        const startP = Math.max(1, page - 2);
        const endP = Math.min(totalPages, startP + 4);
        for (let p = startP; p <= endP; p++) {
            const pBtn = document.createElement('button');
            pBtn.type = 'button';
            pBtn.className = `page-btn ${p === page ? 'active' : ''}`;
            pBtn.setAttribute('data-audit-page', String(p));
            pBtn.textContent = String(p);
            if (p === page) pBtn.setAttribute('aria-current', 'page');
            controls.appendChild(pBtn);
        }

        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'page-btn page-nav';
        nextBtn.setAttribute('data-audit-page', String(page + 1));
        nextBtn.disabled = page >= totalPages;
        nextBtn.textContent = 'Berikutnya →';
        controls.appendChild(nextBtn);

        paginationEl.append(info, controls);
        paginationEl.classList.remove('hidden');
    }
}

function showAdminSLAGuide() {
    document.querySelectorAll('.admin-nav-item').forEach((it) => it.classList.remove('active'));
    document.getElementById('admin-nav-sla-guide')?.classList.add('active');
    hideAllAdminSubviews();
    document.getElementById('admin-sla-guide')?.classList.remove('hidden');
}

function showAdminChangePassword() {
    document.querySelectorAll('.admin-nav-item').forEach((it) => it.classList.remove('active'));
    document.getElementById('admin-nav-change-password')?.classList.add('active');
    hideAllAdminSubviews();
    document.getElementById('admin-change-password-section')?.classList.remove('hidden');
    document.getElementById('change-pass-feedback')?.classList.add('hidden');
    document.getElementById('admin-change-password-form')?.reset();
    loadTotpStatus();
}

function showTotpFeedback(msg, isErr) {
    const box = document.getElementById('totp-feedback');
    if (!box) return;
    box.textContent = msg;
    box.className = `form-alert ${isErr ? 'error' : 'success'}`;
    box.classList.remove('hidden');
}

function applyTotpUiState(enabled) {
    const badge = document.getElementById('totp-status-badge');
    const offActions = document.getElementById('totp-off-actions');
    const setupArea = document.getElementById('totp-setup-area');
    const disableForm = document.getElementById('admin-totp-disable-form');

    if (badge) {
        badge.textContent = enabled ? '2FA Aktif' : 'Nonaktif';
        badge.className = `totp-badge ${enabled ? 'on' : 'off'}`;
    }
    if (offActions) offActions.classList.toggle('hidden', enabled);
    if (setupArea && enabled) setupArea.classList.add('hidden');
    if (disableForm) disableForm.classList.toggle('hidden', !enabled);
}

function loadTotpStatus() {
    document.getElementById('totp-feedback')?.classList.add('hidden');
    document.getElementById('totp-setup-area')?.classList.add('hidden');
    document.getElementById('admin-totp-enable-form')?.reset();
    document.getElementById('admin-totp-disable-form')?.reset();

    fetch('/api/admin/totp/status', {
        method: 'GET',
        credentials: 'same-origin'
    })
        .then((res) => res.json())
        .then((data) => {
            if (data.success) {
                applyTotpUiState(Boolean(data.enabled));
            }
        })
        .catch(() => applyTotpUiState(false));
}

function handleSetupTotp() {
    const btn = document.getElementById('btn-totp-setup');
    document.getElementById('totp-feedback')?.classList.add('hidden');
    if (btn) btn.disabled = true;

    fetch('/api/admin/totp/setup', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': adminCsrfToken || ''
        }
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal menyiapkan QR 2FA');
            return data;
        })
        .then((data) => {
            const img = document.getElementById('totp-qr-img');
            const secretEl = document.getElementById('totp-secret-display');
            if (img && data.qrDataUrl) img.src = data.qrDataUrl;
            if (secretEl) secretEl.textContent = data.secret || '-';
            document.getElementById('totp-setup-area')?.classList.remove('hidden');
        })
        .catch((err) => showTotpFeedback(err.message, true))
        .finally(() => {
            if (btn) btn.disabled = false;
        });
}

function handleEnableTotp(event) {
    event.preventDefault();
    const currentPassword = document.getElementById('totp-enable-password').value;
    const totpCode = document.getElementById('totp-enable-code').value.trim();

    fetch('/api/admin/totp/enable', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': adminCsrfToken || ''
        },
        body: JSON.stringify({ currentPassword, totpCode })
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal mengaktifkan 2FA');
            return data;
        })
        .then((data) => {
            document.getElementById('admin-totp-enable-form')?.reset();
            applyTotpUiState(true);
            showTotpFeedback(data.message || '2FA berhasil diaktifkan.', false);
        })
        .catch((err) => showTotpFeedback(err.message, true));
}

function handleDisableTotp(event) {
    event.preventDefault();
    const currentPassword = document.getElementById('totp-disable-password').value;
    const totpCode = document.getElementById('totp-disable-code').value.trim();

    fetch('/api/admin/totp/disable', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': adminCsrfToken || ''
        },
        body: JSON.stringify({ currentPassword, totpCode })
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal menonaktifkan 2FA');
            return data;
        })
        .then((data) => {
            document.getElementById('admin-totp-disable-form')?.reset();
            applyTotpUiState(false);
            showTotpFeedback(data.message || '2FA dinonaktifkan.', false);
        })
        .catch((err) => showTotpFeedback(err.message, true));
}

function showAdminDashboard() {
    hideAllAdminSubviews();
    document.getElementById('admin-main-view')?.classList.remove('hidden');
}

function renderAdminReports(searchQuery = '') {
    const container = document.getElementById('admin-table-body');
    const paginationEl = document.getElementById('admin-pagination');
    container.textContent = '';

    let filtered = [...reports];
    if (currentAdminFilter !== 'all') {
        filtered = filtered.filter((r) => r.status === currentAdminFilter);
    }
    if (searchQuery.trim() !== '') {
        const q = searchQuery.toLowerCase();
        filtered = filtered.filter((r) =>
            r.token.toLowerCase().includes(q) ||
            r.title.toLowerCase().includes(q) ||
            r.location.toLowerCase().includes(q) ||
            r.category.toLowerCase().includes(q)
        );
    }

    if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'admin-state-box';
        empty.textContent = searchQuery.trim()
            ? 'Tidak ada laporan yang cocok dengan kata kunci pencarian Anda.'
            : 'Belum ada laporan pada filter status ini.';
        container.appendChild(empty);
        if (paginationEl) {
            paginationEl.textContent = '';
            paginationEl.classList.add('hidden');
        }
        return;
    }

    filtered.sort((a, b) => new Date(b.dateSubmitted) - new Date(a.dateSubmitted));

    const totalItems = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / ADMIN_PAGE_SIZE));
    if (currentAdminPage > totalPages) currentAdminPage = totalPages;
    if (currentAdminPage < 1) currentAdminPage = 1;

    const startIdx = (currentAdminPage - 1) * ADMIN_PAGE_SIZE;
    const pageItems = filtered.slice(startIdx, startIdx + ADMIN_PAGE_SIZE);

    pageItems.forEach((report) => {
        const sla = calculateSLA(report);
        const row = document.createElement('div');
        row.className = 'admin-report-row';

        row.innerHTML = `
            <div class="row-main">
                <div class="row-cat-badge">${escapeHTML(report.category.slice(0, 4).toUpperCase())}</div>
                <div class="row-info">
                    <span class="row-title" title="${escapeHTML(report.title)}">${escapeHTML(report.title)}</span>
                    <div class="row-meta">
                        <span class="row-token-mono">${escapeHTML(report.token)}</span>
                        <span>${escapeHTML(report.location)}</span>
                        <span>${escapeHTML(formatDate(report.dateSubmitted))}</span>
                        <span class="${report.isAnonim ? 'admin-badge-anon' : 'admin-badge-real'}">${report.isAnonim ? 'ANONIM' : 'BERNAMA'}</span>
                    </div>
                </div>
            </div>
            <div class="row-right">
                <span class="status-badge ${escapeHTML(report.status.toLowerCase())}">${escapeHTML(report.status)}</span>
                <span class="sla-badge ${escapeHTML(sla.class)}">${escapeHTML(sla.text)}</span>
                <button type="button" class="btn btn-dark btn-sm" data-open-token="${escapeHTML(report.token)}">Periksa</button>
            </div>
        `;
        container.appendChild(row);
    });

    renderAdminPagination(totalItems, totalPages, startIdx, pageItems.length);
}

function renderAdminPagination(totalItems, totalPages, startIdx, shownCount) {
    const paginationEl = document.getElementById('admin-pagination');
    if (!paginationEl) return;

    const from = startIdx + 1;
    const to = startIdx + shownCount;

    const pageButtons = [];
    for (let p = 1; p <= totalPages; p++) {
        const isCurrent = p === currentAdminPage;
        pageButtons.push(
            `<button type="button" class="page-btn ${isCurrent ? 'active' : ''}" data-admin-page="${p}" ${isCurrent ? 'aria-current="page"' : ''} aria-label="Halaman ${p}">${p}</button>`
        );
    }

    paginationEl.innerHTML = `
        <span class="pagination-info">Menampilkan <strong>${from}&ndash;${to}</strong> dari <strong>${totalItems}</strong> laporan (Hal. ${currentAdminPage}/${totalPages})</span>
        <div class="pagination-controls">
            <button type="button" class="page-btn page-nav" data-admin-page="${currentAdminPage - 1}" ${currentAdminPage <= 1 ? 'disabled' : ''} aria-label="Halaman sebelumnya">&larr; Sebelumnya</button>
            ${pageButtons.join('')}
            <button type="button" class="page-btn page-nav" data-admin-page="${currentAdminPage + 1}" ${currentAdminPage >= totalPages ? 'disabled' : ''} aria-label="Halaman berikutnya">Berikutnya &rarr;</button>
        </div>
    `;
    paginationEl.classList.remove('hidden');
}

function truncateChartLabel(text, maxLen = 28) {
    const str = String(text || '');
    return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
}

function renderAdminAnalytics(reportsList) {
    const list = reportsList || [];
    const total = list.length;

    const anonCount = list.filter((r) => r.isAnonim).length;
    const namedCount = total - anonCount;
    const resolvedCount = list.filter((r) => r.status === 'Selesai').length;
    const rejectedCount = list.filter((r) => r.status === 'Ditolak').length;
    const activeCount = total - resolvedCount - rejectedCount;
    const evidenceCount = list.filter((r) => Boolean(r.hasFile || r.fileName)).length;

    let slaSafe = 0;
    let slaWarning = 0;
    let slaOverdue = 0;
    list.forEach((r) => {
        const sla = calculateSLA(r);
        if (sla.wasOverdue) slaOverdue++;
        else if (sla.class === 'sla-warning') slaWarning++;
        else slaSafe++;
    });

    const slaRate = total > 0 ? Math.round(((slaSafe + slaWarning) / total) * 100) : 100;
    const resRate = total > 0 ? Math.round((resolvedCount / total) * 100) : 0;
    const evRate = total > 0 ? Math.round((evidenceCount / total) * 100) : 0;

    const setEl = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    };

    setEl('ana-total', total);
    setEl('ana-anon-split', `${anonCount} Anonim • ${namedCount} Bernama`);
    setEl('ana-sla-rate', `${slaRate}%`);
    setEl('ana-sla-sub', `${slaSafe + slaWarning} sesuai/aktif • ${slaOverdue} terlambat`);
    setEl('ana-resolution-rate', `${resRate}%`);
    setEl('ana-resolution-sub', `${resolvedCount} selesai • ${activeCount} aktif • ${rejectedCount} ditolak`);
    setEl('ana-evidence-rate', `${evRate}%`);
    setEl('ana-evidence-sub', `${evidenceCount} dari ${total} berlampiran`);

    const period = document.getElementById('analytics-period')?.value || '7d';
    renderAnalyticsTrendChart(list, period);
    renderAnalyticsStatusDonut(list);
    renderAnalyticsSlaIdentity(list, { slaSafe, slaWarning, slaOverdue, anonCount, namedCount, evidenceCount });
    renderAnalyticsCategoryBars(list);
    renderAnalyticsTopOpd(list);
}

function renderAnalyticsTrendChart(reportsList, period) {
    const container = document.getElementById('ana-trend-chart');
    const subEl = document.getElementById('ana-trend-subtitle');
    if (!container) return;

    if (subEl) {
        if (period === '6m') subEl.textContent = 'Distribusi jumlah pengaduan masuk dalam 6 bulan terakhir';
        else if (period === '30d') subEl.textContent = 'Distribusi jumlah pengaduan masuk dalam 30 hari terakhir';
        else subEl.textContent = 'Distribusi jumlah pengaduan masuk dalam 7 hari terakhir';
    }

    const buckets = buildTrendBuckets(reportsList, period);
    const width = 680;
    const height = 210;
    const padL = 36;
    const padR = 24;
    const padT = 26;
    const padB = 34;
    const maxVal = Math.max(4, ...buckets.map((b) => b.count));
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    const points = buckets.map((b, i) => {
        const x = padL + (i * plotW) / Math.max(1, buckets.length - 1);
        const y = padT + plotH - (b.count / maxVal) * plotH;
        return { x, y, ...b };
    });

    const lineD = points.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L ${points[points.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`;

    const yTicks = [0, 0.5, 1].map((ratio) => {
        const y = (padT + plotH - ratio * plotH).toFixed(1);
        const val = Math.round(maxVal * ratio);
        return `
            <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="#E4E4E7" stroke-width="1" stroke-dasharray="3 3" />
            <text x="${padL - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#71717A">${val}</text>
        `;
    }).join('');

    const showAllValues = points.length <= 10;
    const dots = points.map((p) => {
        const dotRadius = points.length > 15 ? 3 : 4.5;
        const valText = (showAllValues || p.count > 0)
            ? `<text x="${p.x.toFixed(1)}" y="${(p.y - 9).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="700" fill="#111111">${p.count}</text>`
            : '';
        const xLabel = p.label
            ? `<text x="${p.x.toFixed(1)}" y="${height - 10}" text-anchor="middle" font-size="10" fill="#52525B">${escapeHTML(p.label)}</text>`
            : '';
        return `
            <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${dotRadius}" fill="#111111" stroke="#FFFFFF" stroke-width="2" />
            ${valText}
            ${xLabel}
        `;
    }).join('');

    container.innerHTML = `
        <svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Grafik area tren volume pengaduan">
            <defs>
                <linearGradient id="anaTrendGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#111111" stop-opacity="0.18" />
                    <stop offset="100%" stop-color="#111111" stop-opacity="0.01" />
                </linearGradient>
            </defs>
            ${yTicks}
            <path d="${areaD}" fill="url(#anaTrendGrad)" />
            <path d="${lineD}" fill="none" stroke="#111111" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
            ${dots}
        </svg>
    `;
}

function renderAnalyticsStatusDonut(reportsList) {
    const container = document.getElementById('ana-status-chart');
    if (!container) return;

    const total = reportsList.length;
    const statuses = [
        { key: 'Diajukan', label: 'Diajukan', color: '#D97706' },
        { key: 'Diverifikasi', label: 'Diverifikasi', color: '#2563EB' },
        { key: 'Ditindaklanjuti', label: 'Ditindaklanjuti', color: '#4F46E5' },
        { key: 'Selesai', label: 'Selesai', color: '#16A34A' },
        { key: 'Ditolak', label: 'Ditolak', color: '#DC2626' }
    ];

    const items = statuses.map((s) => {
        const count = reportsList.filter((r) => r.status === s.key).length;
        const pct = total > 0 ? Math.round((count / total) * 100) : 0;
        return { ...s, count, pct };
    });

    const r = 54;
    const cx = 75;
    const cy = 75;
    const circ = 2 * Math.PI * r;
    let offset = 0;

    const arcs = total === 0
        ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#E4E4E7" stroke-width="18" />`
        : items.filter((it) => it.count > 0).map((it) => {
            const segLen = (it.count / total) * circ;
            const dashOffset = -offset;
            offset += segLen;
            return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${it.color}" stroke-width="18" stroke-dasharray="${segLen.toFixed(2)} ${(circ - segLen).toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})" />`;
        }).join('');

    const legendRows = items.map((it, idx) => {
        const y = 18 + idx * 28;
        return `
            <rect x="0" y="${y - 9}" width="10" height="10" rx="3" fill="${it.color}" />
            <text x="16" y="${y}" font-size="11.5" font-weight="600" fill="#111111">${escapeHTML(it.label)}</text>
            <text x="180" y="${y}" text-anchor="end" font-size="11.5" font-weight="700" fill="#111111">${it.count} (${it.pct}%)</text>
        `;
    }).join('');

    container.innerHTML = `
        <div class="donut-layout">
            <svg viewBox="0 0 150 150" width="150" height="150" role="img" aria-label="Diagram donat komposisi status laporan">
                <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#F4F4F5" stroke-width="18" />
                ${arcs}
                <text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="22" font-weight="800" fill="#111111">${total}</text>
                <text x="${cx}" y="${cy + 14}" text-anchor="middle" font-size="10" font-weight="600" fill="#52525B">Aduan</text>
            </svg>
            <svg viewBox="0 0 184 150" width="184" height="150" aria-hidden="true">
                ${legendRows}
            </svg>
        </div>
    `;
}

function renderAnalyticsSlaIdentity(reportsList, metrics) {
    const container = document.getElementById('ana-sla-identity-chart');
    if (!container) return;

    const total = reportsList.length;
    const width = 340;
    const barW = 300;
    const x0 = 20;

    const groups = [
        {
            title: 'Kepatuhan SLA (Aman / Jatuh Tempo / Terlambat)',
            segments: [
                { label: `Aman (${metrics.slaSafe})`, count: metrics.slaSafe, color: '#16A34A' },
                { label: `Jatuh Tempo (${metrics.slaWarning})`, count: metrics.slaWarning, color: '#D97706' },
                { label: `Terlambat (${metrics.slaOverdue})`, count: metrics.slaOverdue, color: '#DC2626' }
            ]
        },
        {
            title: 'Privasi Pelapor (Anonim vs Identitas Asli)',
            segments: [
                { label: `Anonim (${metrics.anonCount})`, count: metrics.anonCount, color: '#111111' },
                { label: `Bernama (${metrics.namedCount})`, count: metrics.namedCount, color: '#71717A' }
            ]
        },
        {
            title: 'Ketersediaan Bukti Lampiran',
            segments: [
                { label: `Berlampiran (${metrics.evidenceCount})`, count: metrics.evidenceCount, color: '#2563EB' },
                { label: `Tanpa Bukti (${total - metrics.evidenceCount})`, count: Math.max(0, total - metrics.evidenceCount), color: '#D4D4D8' }
            ]
        }
    ];

    const blocks = groups.map((grp, gIdx) => {
        const yBase = 16 + gIdx * 62;
        let curX = x0;
        const rects = total === 0
            ? `<rect x="${x0}" y="${yBase + 8}" width="${barW}" height="12" rx="6" fill="#F4F4F5" />`
            : grp.segments.map((seg) => {
                const w = (seg.count / total) * barW;
                const rect = w > 0 ? `<rect x="${curX.toFixed(1)}" y="${yBase + 8}" width="${w.toFixed(1)}" height="12" fill="${seg.color}" />` : '';
                curX += w;
                return rect;
            }).join('');

        const legendItems = grp.segments.map((seg, sIdx) => {
            const lx = x0 + sIdx * 102;
            return `
                <circle cx="${lx + 4}" cy="${yBase + 34}" r="4" fill="${seg.color}" />
                <text x="${lx + 12}" y="${yBase + 38}" font-size="10" font-weight="600" fill="#3F3F46">${escapeHTML(seg.label)}</text>
            `;
        }).join('');

        return `
            <text x="${x0}" y="${yBase}" font-size="11" font-weight="700" fill="#111111">${escapeHTML(grp.title)}</text>
            <rect x="${x0}" y="${yBase + 8}" width="${barW}" height="12" rx="6" fill="#F4F4F5" />
            ${rects}
            ${legendItems}
        `;
    }).join('');

    container.innerHTML = `
        <svg viewBox="0 0 ${width} 200" width="100%" role="img" aria-label="Grafik proporsi kinerja SLA, anonimitas pelapor, dan kelengkapan bukti">
            ${blocks}
        </svg>
    `;
}

function renderAnalyticsCategoryBars(reportsList) {
    const container = document.getElementById('ana-category-chart');
    if (!container) return;

    const total = reportsList.length;
    const categories = [
        'Korupsi',
        'Pungli',
        'Gratifikasi',
        'Benturan Kepentingan',
        'Penyalahgunaan Wewenang',
        'Pelanggaran Disiplin'
    ];

    const ranked = categories
        .map((cat) => ({
            name: cat,
            count: reportsList.filter((r) => r.category === cat).length
        }))
        .sort((a, b) => b.count - a.count);

    const maxVal = Math.max(1, ...ranked.map((c) => c.count));
    const width = 680;
    const rowH = 34;
    const height = ranked.length * rowH + 14;
    const labelX = 188;
    const barMaxW = 390;

    const rowsSvg = ranked.map((cat, idx) => {
        const y = 20 + idx * rowH;
        const barW = Math.max(cat.count > 0 ? 6 : 0, (cat.count / maxVal) * barMaxW);
        const pct = total > 0 ? Math.round((cat.count / total) * 100) : 0;
        const barFill = idx === 0 && cat.count > 0 ? '#111111' : '#52525B';
        return `
            <text x="0" y="${y}" font-size="12" font-weight="600" fill="#111111">${escapeHTML(cat.name)}</text>
            <rect x="${labelX}" y="${y - 11}" width="${barMaxW}" height="14" rx="7" fill="#F4F4F5" />
            <rect x="${labelX}" y="${y - 11}" width="${barW.toFixed(1)}" height="14" rx="7" fill="${barFill}" />
            <text x="${labelX + barMaxW + 12}" y="${y}" font-size="11.5" font-weight="700" fill="#111111">${cat.count} (${pct}%)</text>
        `;
    }).join('');

    container.innerHTML = `
        <svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Grafik batang distribusi jenis pelanggaran">
            ${rowsSvg}
        </svg>
    `;
}

function renderAnalyticsTopOpd(reportsList) {
    const container = document.getElementById('ana-opd-chart');
    if (!container) return;

    if (reportsList.length === 0) {
        container.innerHTML = '<div class="admin-state-box">Belum ada data OPD/lokasi terlapor.</div>';
        return;
    }

    const opdMap = new Map();
    reportsList.forEach((r) => {
        const loc = (r.location || 'Tidak Disebutkan').trim();
        const cur = opdMap.get(loc) || { name: loc, total: 0, resolved: 0, active: 0 };
        cur.total += 1;
        if (r.status === 'Selesai' || r.status === 'Ditolak') cur.resolved += 1;
        else cur.active += 1;
        opdMap.set(loc, cur);
    });

    const ranked = Array.from(opdMap.values())
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
        .slice(0, 6);

    const maxVal = Math.max(1, ...ranked.map((o) => o.total));
    const width = 680;
    const rowH = 36;
    const height = ranked.length * rowH + 34;
    const barX = 225;
    const barMaxW = 285;

    const rowsSvg = ranked.map((opd, idx) => {
        const y = 36 + idx * rowH;
        const activeW = (opd.active / maxVal) * barMaxW;
        const resolvedW = (opd.resolved / maxVal) * barMaxW;
        return `
            <text x="0" y="${y}" font-size="11.5" font-weight="600" fill="#111111">${escapeHTML(truncateChartLabel(opd.name, 31))}</text>
            <rect x="${barX}" y="${y - 11}" width="${barMaxW}" height="14" rx="7" fill="#F4F4F5" />
            ${activeW > 0 ? `<rect x="${barX}" y="${y - 11}" width="${activeW.toFixed(1)}" height="14" rx="4" fill="#111111" />` : ''}
            ${resolvedW > 0 ? `<rect x="${(barX + activeW).toFixed(1)}" y="${y - 11}" width="${resolvedW.toFixed(1)}" height="14" rx="4" fill="#16A34A" />` : ''}
            <text x="${barX + barMaxW + 10}" y="${y}" font-size="11" font-weight="700" fill="#111111">${opd.total} (${opd.active} aktif / ${opd.resolved} selesai)</text>
        `;
    }).join('');

    container.innerHTML = `
        <svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Grafik OPD paling banyak dilaporkan">
            <rect x="${barX}" y="4" width="10" height="10" rx="2" fill="#111111" />
            <text x="${barX + 15}" y="13" font-size="10.5" font-weight="600" fill="#3F3F46">Masih Aktif</text>
            <rect x="${barX + 95}" y="4" width="10" height="10" rx="2" fill="#16A34A" />
            <text x="${barX + 110}" y="13" font-size="10.5" font-weight="600" fill="#3F3F46">Selesai / Ditutup</text>
            ${rowsSvg}
        </svg>
    `;
}

function openAdminDetail(token) {
    const report = reports.find((r) => r.token === token);
    if (!report) return;

    document.getElementById('admin-update-token').value = report.token;
    document.getElementById('admin-detail-token').textContent = report.token;
    document.getElementById('admin-detail-date').textContent = formatDate(report.dateSubmitted);
    document.getElementById('admin-detail-cat').textContent = report.category;
    document.getElementById('admin-detail-title').textContent = report.title;
    document.getElementById('admin-detail-opd').textContent = report.location;
    document.getElementById('admin-detail-incident-date').textContent = formatDate(report.incidentDate);

    const sla = calculateSLA(report);
    const slaEl = document.getElementById('admin-detail-sla');
    slaEl.textContent = '';
    const slaBadge = document.createElement('span');
    slaBadge.className = `sla-badge ${sla.class}`;
    slaBadge.textContent = sla.deadline ? `${sla.text} (${formatDate(sla.deadline)})` : sla.text;
    slaEl.appendChild(slaBadge);

    const repType = document.getElementById('admin-detail-reporter-type');
    const repName = document.getElementById('admin-detail-reporter-name');
    const repNik = document.getElementById('admin-detail-reporter-nik');
    const repContact = document.getElementById('admin-detail-reporter-contact');

    repType.textContent = '';
    const repBadge = document.createElement('span');
    if (report.isAnonim) {
        repBadge.className = 'admin-badge-anon';
        repBadge.textContent = 'ANONIM';
        repName.textContent = 'Anonim (Dirahasiakan)';
        repNik.textContent = '-';
        repContact.textContent = '-';
    } else {
        repBadge.className = 'admin-badge-real';
        repBadge.textContent = 'IDENTITAS ASLI';
        repName.textContent = report.reporterName || '-';
        repNik.textContent = report.reporterNik || '-';
        repContact.textContent = `${report.reporterEmail || '-'} / ${report.reporterHp || '-'}`;
    }
    repType.appendChild(repBadge);

    document.getElementById('admin-detail-desc').textContent = report.description;

    const fileArea = document.getElementById('admin-detail-file');
    fileArea.textContent = '';
    if (report.fileName && report.hasFile) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'evidence-download-link';
        btn.setAttribute('data-admin-evidence', '1');
        btn.setAttribute('data-token', report.token);
        btn.setAttribute('data-filename', report.fileName);
        btn.textContent = `Unduh Bukti: ${report.fileName}`;
        fileArea.appendChild(btn);
    } else {
        fileArea.textContent = 'Tidak ada bukti dilampirkan.';
    }

    document.getElementById('admin-status-select').value = report.status;
    document.getElementById('admin-response-text').value = '';
    const adminFileInput = document.getElementById('admin-response-file');
    if (adminFileInput) adminFileInput.value = '';
    adminSelectedFileBase64 = null;
    adminSelectedFileName = '';

    renderAdminDetailHistory(report);
    document.getElementById('modal-admin-detail').classList.add('active');
}

function closeAdminDetailModal() {
    document.getElementById('modal-admin-detail').classList.remove('active');
}

function renderAdminDetailHistory(report) {
    const container = document.getElementById('admin-detail-history-list');
    container.textContent = '';

    const logHistory = (report.history || []).filter((h) => h.note && h.note.trim() !== '');
    if (logHistory.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'response-empty';
        empty.textContent = 'Belum ada riwayat tanggapan.';
        container.appendChild(empty);
        return;
    }

    const sorted = [...logHistory].sort((a, b) => new Date(b.date) - new Date(a.date));
    sorted.forEach((item) => {
        const div = document.createElement('div');
        div.className = 'history-item';

        const meta = document.createElement('div');
        meta.className = 'history-meta';
        const statusSpan = document.createElement('span');
        statusSpan.className = `status-badge ${item.status.toLowerCase()}`;
        statusSpan.textContent = item.status;
        const dateSpan = document.createElement('span');
        dateSpan.textContent = formatDate(item.date);
        meta.append(statusSpan, dateSpan);

        const body = document.createElement('div');
        const senderStrong = document.createElement('strong');
        senderStrong.textContent = item.isUserMsg ? 'Pelapor: ' : 'Admin: ';
        body.appendChild(senderStrong);
        body.appendChild(document.createTextNode(item.note));

        div.append(meta, body);

        if (item.fileName && item.hasFile && item.id) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'evidence-download-link';
            btn.setAttribute('data-admin-evidence', '1');
            btn.setAttribute('data-token', report.token);
            btn.setAttribute('data-history-id', String(item.id));
            btn.setAttribute('data-filename', item.fileName);
            btn.textContent = `Lampiran: ${item.fileName}`;
            div.appendChild(btn);
        }

        container.appendChild(div);
    });
}

function handleAdminUpdateStatus(event) {
    event.preventDefault();
    const token = document.getElementById('admin-update-token').value;
    const status = document.getElementById('admin-status-select').value;
    const note = document.getElementById('admin-response-text').value.trim();
    const btn = document.getElementById('btn-save-status');

    if (btn) btn.disabled = true;

    fetch('/api/admin/reports/update-status', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': adminCsrfToken || ''
        },
        body: JSON.stringify({
            token,
            status,
            note,
            fileName: adminSelectedFileName,
            fileData: adminSelectedFileBase64
        })
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal memperbarui status pengaduan');
            closeAdminDetailModal();
            fetchAdminReports();
        })
        .catch((err) => alert(err.message))
        .finally(() => {
            if (btn) btn.disabled = false;
        });
}

function openConfirmDeleteModal() {
    const token = document.getElementById('admin-update-token')?.value;
    if (!token) return;
    document.getElementById('delete-confirm-token').textContent = token;
    document.getElementById('delete-confirm-token-input').value = token;
    document.getElementById('delete-confirm-password').value = '';
    const errBox = document.getElementById('delete-confirm-error');
    if (errBox) errBox.classList.add('hidden');
    document.getElementById('modal-confirm-delete')?.classList.add('active');
    document.getElementById('delete-confirm-password')?.focus();
}

function closeConfirmDeleteModal() {
    document.getElementById('modal-confirm-delete')?.classList.remove('active');
    const passInput = document.getElementById('delete-confirm-password');
    if (passInput) passInput.value = '';
}

function handleAdminDeleteReport(event) {
    event.preventDefault();
    const token = document.getElementById('delete-confirm-token-input')?.value;
    const currentPassword = document.getElementById('delete-confirm-password')?.value || '';
    const errBox = document.getElementById('delete-confirm-error');
    const submitBtn = document.getElementById('btn-confirm-delete-submit');
    if (!token || !currentPassword) return;

    if (errBox) errBox.classList.add('hidden');
    if (submitBtn) submitBtn.disabled = true;

    fetch('/api/admin/reports/delete', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': adminCsrfToken || ''
        },
        body: JSON.stringify({ token, currentPassword })
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal menghapus laporan');
            closeConfirmDeleteModal();
            closeAdminDetailModal();
            fetchAdminReports();
            updateHomeStats();
        })
        .catch((err) => {
            if (errBox) {
                errBox.textContent = err.message;
                errBox.classList.remove('hidden');
            }
        })
        .finally(() => {
            if (submitBtn) submitBtn.disabled = false;
        });
}

function resetMockData() {
    if (!confirm('Apakah Anda yakin ingin mengosongkan seluruh data laporan? Semua laporan akan dihapus permanen.')) {
        return;
    }
    fetch('/api/admin/reports/reset', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
            'X-CSRF-Token': adminCsrfToken || ''
        }
    })
        .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'Gagal mengosongkan database');
            alert('Seluruh data laporan berhasil dikosongkan.');
            fetchAdminReports();
        })
        .catch((err) => alert(err.message));
}

function updateHomeStats() {
    fetch('/api/reports/stats')
        .then((res) => res.json())
        .then((data) => {
            if (data.success) {
                document.getElementById('stat-total').textContent = data.total;
                document.getElementById('stat-pending').textContent = data.pending;
                document.getElementById('stat-process').textContent = data.process;
                document.getElementById('stat-resolved').textContent = data.resolved;
            }
        })
        .catch((err) => console.error('Error fetching home stats:', err));
}
