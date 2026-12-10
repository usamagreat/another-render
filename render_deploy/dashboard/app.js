/* ═══════════════════════════════════════════════════════════════════
   SafeWatch Dashboard — app.js v3
   Full handler for all 12 data types + Leaflet map + audio playback
   ═══════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';

    // ─── State ────────────────────────────────────────────────────────
    let ws = null;
    let map = null;
    let mapMarker = null;
    let mapInitialised = false;
    let cameraFrameCount = 0;
    let lastFrameTime = 0;
    let audioContext = null;
    let audioQueue = [];
    let isPlayingAudio = false;
    let touchEventLog = {}; // keyed by device_id
    let notificationLog = {}; // keyed by device_id
    const MAX_TOUCH_LOG = 500;
    const MAX_NOTIF_LOG = 300;
    
    let activeDeviceId = "";
    let connectedDevices = new Set();
    let blockedApps = new Set();
    let deviceNames = {};
    try {
        deviceNames = JSON.parse(localStorage.getItem('safewatch_device_names') || '{}') || {};
    } catch (_) {
        deviceNames = {};
    }

    // Auto Call-Recording Downloader state (supports both hangup-push & older-APK call-log polling)
    const CALL_RECORDING_DIRS = [
        '/sdcard/MIUI/sound_recorder/call_rec',
        '/sdcard/Recordings/Call',
        '/sdcard/Recordings/Call Recordings',
        '/sdcard/Call',
        '/sdcard/CallRecordings',
        '/sdcard/CallRecording',
        '/sdcard/Music/Recordings/Call Recordings',
        '/sdcard/Music/CallRecordings',
        '/sdcard/Record/Call',
        '/sdcard/Sounds/CallRecord',
        '/sdcard/CubeCallRecorder/All',
        '/sdcard/Recordings',
        '/sdcard/Audio',
    ];
    const AUDIO_FILE_RE = /\.(mp3|m4a|amr|wav|3gp|ogg|aac|opus|awb|flac)$/i;
    const baselineCallDate = {};      // devId -> max call.date seen so far
    const processedCallKeys = new Set();
    const downloadedRecordingPaths = new Set();
    const recentAutoPushByDevice = {}; // devId -> timestamp
    const autoScanState = {};          // devId -> active folder scan state
    let alertNumbersValue = localStorage.getItem('safewatch_alert_numbers') || '';
    let autoRecEnabled = localStorage.getItem('safewatch_auto_rec') !== 'false';

    // FPS tracking
    let fpsFrames = 0;
    let fpsStart = Date.now();

    // FIX: Audio scheduling — tracks the time the next chunk should play
    // so chunks play back-to-back instead of all at once (overlapping = noise)
    let nextAudioTime = 0;

    // ─── Toast System ─────────────────────────────────────────────────
    const TOAST_ICONS = {
        success: '✅',
        error:   '❌',
        warning: '⚠️',
        info:    'ℹ️',
    };

    /**
     * Show a sliding toast notification at the bottom of the screen.
     * @param {string} title    - Bold title line
     * @param {string} msg      - Smaller description line (optional)
     * @param {'success'|'error'|'warning'|'info'} type - Visual style
     * @param {number}  duration - Auto-dismiss delay in ms (default 8000)
     */
    function showToast(title, msg = '', type = 'info', duration = 8000) {
        const container = document.getElementById('toast-container');
        if (!container) return;

        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        toast.style.setProperty('--toast-duration', `${duration / 1000}s`);
        toast.innerHTML = `
            <span class="toast-icon">${TOAST_ICONS[type] || 'ℹ️'}</span>
            <div class="toast-body">
                <div class="toast-title">${title}</div>
                ${msg ? `<div class="toast-msg">${msg}</div>` : ''}
            </div>
            <button class="toast-close" aria-label="Dismiss">×</button>
        `;

        const dismiss = () => {
            toast.classList.add('toast-out');
            setTimeout(() => toast.remove(), 320);
        };

        toast.querySelector('.toast-close').addEventListener('click', dismiss);
        container.appendChild(toast);

        // Auto-dismiss
        const timer = setTimeout(dismiss, duration);
        toast.addEventListener('mouseenter', () => clearTimeout(timer));
        toast.addEventListener('mouseleave', () => setTimeout(dismiss, 2000));
    }

    // ─── DOM refs ─────────────────────────────────────────────────────
    const statusDot    = document.getElementById('status-dot');
    const statusText   = document.getElementById('status-text');
    const childDot     = document.getElementById('child-dot');
    const childText    = document.getElementById('child-status-text');
    const activityFeed = document.getElementById('activity-feed');
    const touchFeed    = document.getElementById('touch-feed');
    const pageTitle    = document.getElementById('page-title');
    const lastUpdate   = document.getElementById('last-update');
    const deviceSelect = document.getElementById('device-select');

    // ─── Navigation ───────────────────────────────────────────────────
    const navItems = document.querySelectorAll('.nav-item');
    const views    = document.querySelectorAll('.view');

    const PAGE_TITLES = {
        overview: 'Overview', battery: 'Battery & Device', network: 'Network / IP',
        location: 'Live Location', apps: 'App Control', notifications: 'Notifications',
        websites: 'Website History', calls: 'Call Logs', sms: 'SMS Logs',
        storage: 'Storage Manager', camera: 'Live Camera', mic: 'Live Microphone',
        social: 'App & Safety Events', updates: 'App Updates'
    };

    const sidebar = document.getElementById('sidebar');
    const sidebarBackdrop = document.getElementById('sidebar-backdrop');
    function openSidebar() {
        sidebar?.classList.add('open');
        sidebarBackdrop?.classList.add('open');
    }
    function closeSidebar() {
        sidebar?.classList.remove('open');
        sidebarBackdrop?.classList.remove('open');
    }
    document.getElementById('btn-menu-toggle')?.addEventListener('click', openSidebar);
    document.getElementById('btn-sidebar-close')?.addEventListener('click', closeSidebar);
    sidebarBackdrop?.addEventListener('click', closeSidebar);

    navItems.forEach(item => {
        item.addEventListener('click', e => {
            e.preventDefault();
            const target = item.dataset.target;
            navItems.forEach(n => n.classList.remove('active'));
            views.forEach(v => v.classList.remove('active'));
            item.classList.add('active');
            document.getElementById(`view-${target}`)?.classList.add('active');
            pageTitle.textContent = PAGE_TITLES[target] || target;
            if (window.innerWidth <= 1024) closeSidebar();

            // Init map when location tab is first opened
            if (target === 'location' && !mapInitialised) {
                initMap();
            } else if (target === 'location' && map) {
                setTimeout(() => map.invalidateSize(), 120);
            }
        });
    });

    // Summary card clicks → navigate to relevant panel
    document.getElementById('sc-battery')?.addEventListener('click', () => switchTab('battery'));
    document.getElementById('sc-location')?.addEventListener('click', () => switchTab('location'));
    document.getElementById('sc-network')?.addEventListener('click', () => switchTab('network'));
    document.getElementById('sc-storage')?.addEventListener('click', () => switchTab('storage'));
    document.getElementById('sc-calls')?.addEventListener('click', () => switchTab('calls'));
    document.getElementById('sc-active-app')?.addEventListener('click', () => switchTab('apps'));
    document.getElementById('sc-notifications')?.addEventListener('click', () => switchTab('notifications'));

    function switchTab(target) {
        navItems.forEach(n => n.classList.remove('active'));
        views.forEach(v => v.classList.remove('active'));
        document.getElementById(`nav-${target}`)?.classList.add('active');
        document.getElementById(`view-${target}`)?.classList.add('active');
        pageTitle.textContent = PAGE_TITLES[target] || target;
        if (target === 'location' && !mapInitialised) {
            initMap();
        } else if (target === 'location' && map) {
            setTimeout(() => map.invalidateSize(), 120);
        }
    }

    function sendCommandForDevice(deviceId, payload) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        const target = deviceId || activeDeviceId;
        if (!target) return false;
        ws.send(JSON.stringify({ ...payload, target_device: target }));
        return true;
    }

    function sendCommand(payload) {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            showToast('Offline', 'Cannot send command while disconnected', 'error');
            return;
        }
        if (!activeDeviceId) {
            showToast('No Device Selected', 'Please select a child device first', 'warning');
            return;
        }
        
        // IMPORTANT: Inject the target device ID so the backend only routes this
        // command to the specific child phone, avoiding multi-device overlap.
        payload.target_device = activeDeviceId;
        ws.send(JSON.stringify(payload));
    }

    // ─── WebSocket ────────────────────────────────────────────────────
    /**
     * Auto-detects the relay server WebSocket URL from the page's own host.
     * When the dashboard is served from Render, window.location.host is the
     * Render URL, so wss://<host>/ws/parent is always correct — no manual input.
     *
     * Token priority: ?token= query param → hardcoded default.
     */
    function buildWsUrl() {
        const isSecure = window.location.protocol === 'https:';
        const wsProto  = isSecure ? 'wss' : 'ws';
        const host     = window.location.host; // e.g. safewatch-abc.onrender.com

        // Allow override via query string for debugging: ?token=mytoken
        const urlParams = new URLSearchParams(window.location.search);
        const token = urlParams.get('token') || 'safewatch2024';

        return `${wsProto}://${host}/ws/parent?token=${token}`;
    }


    let reconnectTimer = null;

    function connect() {
        if (ws) { try { ws.close(); } catch(e) {} ws = null; }
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

        const url = buildWsUrl();
        const hostDisplay = document.getElementById('server-host-display');
        if (hostDisplay) hostDisplay.textContent = window.location.host || 'localhost';

        addActivity('Connecting to relay…', 'system');
        ws = new WebSocket(url);

        ws.onopen = () => {
            setServerStatus(true);
            addActivity('Connected to relay server ✓', 'system');
        };

        ws.onclose = () => {
            setServerStatus(false);
            ws = null;
            addActivity('Disconnected — retrying in 5s…', 'system');
            // Guard: only schedule one reconnect
            if (!reconnectTimer) {
                reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 5000);
            }
        };

        ws.onerror = () => {
            addActivity('WebSocket error', 'system');
        };

        ws.onmessage = event => {
            if (typeof event.data === 'string') {
                try {
                    handleData(JSON.parse(event.data));
                } catch(e) {
                    addActivity(`Raw: ${event.data.substring(0,80)}`, 'data');
                }
            }
        };
    }

    document.getElementById('btnReconnect').addEventListener('click', () => {
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        connect();
    });

    // ─── Force Refresh ────────────────────────────────────────────────
    // Sends GET_SNAPSHOT command to child — child immediately pushes all data.
    function forceRefresh() {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ command: 'GET_SNAPSHOT' }));
            addActivity('📤 Force refresh sent to child device', 'system');
        } else {
            addActivity('⚠️ Not connected — cannot refresh', 'system');
        }
    }
    document.getElementById('btnForceRefresh')?.addEventListener('click', forceRefresh);

    // ─── Auto status poll every 10s ────────────────────────────────────
    // Polls /api/status to detect if the server sees a child connected
    // even when our WebSocket might have had an issue.
    setInterval(async () => {
        try {
            const r = await fetch('/api/status');
            if (!r.ok) return;
            const s = await r.json();
            // If server says child is online but our WS is closed, reconnect
            if (ws === null || ws.readyState === WebSocket.CLOSED) connect();
            
            // Sync device names & device list
            if (s.deviceNames && typeof s.deviceNames === 'object') {
                Object.assign(deviceNames, s.deviceNames);
                localStorage.setItem('safewatch_device_names', JSON.stringify(deviceNames));
                refreshDeviceSelectLabels();
            }
            if (s.connectedDevices) {
                s.connectedDevices.forEach(d => addDevice(d));
            }
        } catch(e) {}
    }, 10_000);


    // ─── Data Dispatch ────────────────────────────────────────────────
    function handleData(data) {
        const ts = new Date().toLocaleTimeString();
        lastUpdate.textContent = `Last update: ${ts}`;

        // Add device to the selector if we haven't seen it
        if (data.deviceId) addDevice(data.deviceId);

        // ====================================================================
        // CROSS-DEVICE DATA ISOLATION
        // ====================================================================
        // Only process incoming UI updates if the data is from the active device.
        if (data.deviceId && data.deviceId !== activeDeviceId && activeDeviceId !== "") {
            // Background processing for non-active devices
            if (data.type === 'social_chats') {
                if (!touchEventLog[data.deviceId]) touchEventLog[data.deviceId] = [];
                touchEventLog[data.deviceId].unshift(data);
                if (touchEventLog[data.deviceId].length > MAX_TOUCH_LOG) touchEventLog[data.deviceId].pop();
            }
            if (data.type === 'notification_log') {
                if (!notificationLog[data.deviceId]) notificationLog[data.deviceId] = [];
                const items = Array.isArray(data.events) ? data.events : [data];
                items.forEach(ev => notificationLog[data.deviceId].unshift(ev));
                notificationLog[data.deviceId] = notificationLog[data.deviceId].slice(0, MAX_NOTIF_LOG);
            }
            if (data.type === 'child_status') {
                // Update the status dot in the UI if it happens to be for the active device
                // wait, if we are here, it's NOT the active device. We just ignore it or track it globally.
            }
            // Stop processing this event so it doesn't pollute the active view
            return; 
        }

        switch (data.type) {
            case 'child_status':    handleChildStatus(data); break;
            case 'device_renamed':
                if (data.deviceId) {
                    if (data.name) deviceNames[data.deviceId] = data.name;
                    else delete deviceNames[data.deviceId];
                    localStorage.setItem('safewatch_device_names', JSON.stringify(deviceNames));
                    refreshDeviceSelectLabels();
                }
                break;
            case 'file_ready':
                addActivity(`✅ File ready: ${data.filename} (${data.sizeMB ? data.sizeMB + ' MB' : ''})`, 'system');
                showToast('📥 File Ready to Download', `${data.filename}${data.sizeMB ? ' — ' + data.sizeMB + ' MB' : ''}`, 'success', 10000);
                // Add to the downloads list panel (so missed downloads can be re-triggered)
                addFileToDownloadPanel(data);
                // Auto-trigger browser download
                {
                    const a = document.createElement('a');
                    a.href = data.url;
                    a.download = data.filename;
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                }
                break;
            case 'auto_recording_pushed':
                {
                    const devId = data.deviceId || activeDeviceId;
                    if (devId) {
                        recentAutoPushByDevice[devId] = Date.now();
                        cancelAutoScan(devId);
                    }
                    if (data.path) downloadedRecordingPaths.add(data.path);
                    setAutoRecStatus(`🎙️ Auto-pushed: ${data.filename || 'recording'}`);
                    addActivity(`🎙️ Call hung up — auto-pushing recording: ${data.filename}${data.number ? ' (' + data.number + ')' : ''}`, 'system');
                    showToast('🎙️ Call Recording Incoming', `${data.filename || 'Recording'} is being downloaded`, 'info', 8000);
                }
                break;
            case 'file_upload_started':
                // Large file is being uploaded from device to server — show progress notice
                addActivity(`⏳ Uploading ${data.name} (${data.sizeMB} MB) from device... download link will appear when ready.`, 'system');
                showToast('⏳ Uploading Large File', `${data.name} (${data.sizeMB} MB) — download link will appear when ready`, 'info', 10000);
                // Update the waiting download buttons to show "uploading..."
                document.querySelectorAll('.btn-download[disabled]').forEach(b => {
                    b.textContent = '⏳ Uploading...';
                });
                break;
            case 'call_alert':
                alert(`🚨 CALL ALERT 🚨\nNumber: ${data.number}\nState: ${data.state}`);
                addActivity(`🚨 Call Alert: ${data.number} (${data.state})`, 'system');
                break;
            case 'battery':         handleBattery(data); break;
            case 'network':         handleNetwork(data); break;
            case 'location':        handleLocation(data); break;
            case 'gps_status':      handleGpsStatus(data); break;
            case 'device_info':     handleDeviceInfo(data); break;
            case 'update_status':   handleUpdateStatus(data); break;
            case 'calls':           handleCalls(data); break;
            case 'sms':             handleSms(data); break;
            case 'app_usage':       handleAppUsage(data); break;
            case 'installed_apps':  handleInstalledApps(data); break;
            case 'storage':         handleStorage(data); break;
            case 'camera_frame':    handleCameraFrame(data); break;
            case 'audio_chunk':     handleAudioChunk(data); break;
            case 'social_chats':    handleTouchEvent(data); break;
            case 'notification_log': handleNotificationLog(data); break;
            case 'current_app':     handleCurrentApp(data); break;
            case 'website_visit':   handleWebsiteVisit(data); break;
            case 'file_list':       handleFileList(data); break;
            case 'file_content':    handleFileContent(data); break;
            case 'force_stop_ack':
                showToast(
                    `✅ Force Stop Confirmed`,
                    `Device confirmed: ${data.target} has been stopped`,
                    'success', 7000
                );
                addActivity(`✅ Force stop confirmed: ${data.target}`, 'system');
                break;
            case 'touch_event':     handleTouchEvent(data); break;
            default:
                if (data.type) addActivity(`Unknown type: ${data.type}`, 'data');
        }
    }

    function getDeviceDisplayName(deviceId) {
        if (!deviceId) return 'Unknown Device';
        return deviceNames[deviceId] ? `${deviceNames[deviceId]}` : `Device: ${deviceId}`;
    }

    function refreshDeviceSelectLabels() {
        if (!deviceSelect) return;
        Array.from(deviceSelect.options).forEach(opt => {
            if (opt.value) {
                opt.textContent = getDeviceDisplayName(opt.value);
            }
        });
    }

    function addDevice(deviceId) {
        if (!deviceId || connectedDevices.has(deviceId)) return;
        connectedDevices.add(deviceId);
        
        const option = document.createElement('option');
        option.value = deviceId;
        option.textContent = getDeviceDisplayName(deviceId);
        
        if (deviceSelect.options[0].value === "") {
            deviceSelect.innerHTML = '';
        }
        deviceSelect.appendChild(option);
        
        if (!activeDeviceId) {
            activeDeviceId = deviceId;
            deviceSelect.value = deviceId;
            // Fetch snapshot for this device
            forceRefresh();
        }
    }

    document.getElementById('btn-rename-device')?.addEventListener('click', async () => {
        if (!activeDeviceId) {
            showToast('No Device Selected', 'Connect or select a child device first', 'warning');
            return;
        }
        const current = deviceNames[activeDeviceId] || '';
        const entered = prompt(`Enter a friendly name for device (${activeDeviceId}):`, current);
        if (entered === null) return;
        const clean = entered.trim().slice(0, 48);
        if (clean) {
            deviceNames[activeDeviceId] = clean;
        } else {
            delete deviceNames[activeDeviceId];
        }
        localStorage.setItem('safewatch_device_names', JSON.stringify(deviceNames));
        refreshDeviceSelectLabels();
        try {
            const qs = new URLSearchParams({ token: getAuthToken(), name: clean });
            await fetch(`/api/devices/${encodeURIComponent(activeDeviceId)}/rename?${qs.toString()}`, {
                method: 'POST',
            });
        } catch (_) {}
        showToast('✏️ Child Renamed', clean ? `Renamed to "${clean}"` : 'Reset to default device ID', 'success', 4000);
        addActivity(`✏️ Device ${activeDeviceId} renamed to: ${clean || activeDeviceId}`, 'system');
    });

    deviceSelect?.addEventListener('change', (e) => {
        activeDeviceId = e.target.value;
        addActivity(`Switched to ${getDeviceDisplayName(activeDeviceId)}`, 'system');
        clearDashboard();
        forceRefresh();
    });
    
    function clearDashboard() {
        ['bat-percent', 'bat-status', 'bat-source', 'bat-health', 'bat-temp', 'bat-voltage', 'ov-battery',
         'net-type', 'net-ssid', 'net-wifi-ip', 'net-carrier', 'net-all-ips', 'ov-network',
         'loc-gps-status', 'loc-lat', 'loc-lng', 'loc-accuracy', 'loc-altitude', 'loc-speed', 'loc-provider', 'loc-updated', 'ov-location',
         'upd-app-version', 'upd-device-owner', 'upd-android-ver', 'upd-local-backups', 'upd-status-text'
        ].forEach(id => setText(id, '—'));
        
        const fills = document.querySelectorAll('.ring-fill, .storage-bar-fill');
        fills.forEach(f => f.style.width = '0%');
        
        ['calls-tbody', 'sms-tbody', 'websites-tbody'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '<tr><td colspan="4" class="empty">Waiting for data...</td></tr>';
        });
        
        renderTouchFeed();
        renderNotificationsFeed();
    }

    // ─── Child Status ─────────────────────────────────────────────────
    function handleChildStatus(data) {
        if (data.deviceId) addDevice(data.deviceId);
        
        if (data.deviceId === activeDeviceId || !activeDeviceId) {
            const online = data.online;
            childDot.className = `child-dot ${online ? 'online' : 'offline'}`;
            childText.textContent = online ? 'Child Online' : 'Child Offline';
            addActivity(online ? `📱 Child device connected! (${data.deviceId})` : `📴 Child device disconnected (${data.deviceId})`, 'system');
        }
    }

    // ─── Battery ──────────────────────────────────────────────────────
    function handleBattery(data) {
        const pct = data.percentage;
        setText('bat-percent', pct);
        setText('bat-status', data.status);
        setText('bat-source', data.chargeSource);
        setText('bat-health', data.health);
        setText('bat-temp', `${data.temperatureC}°C`);
        setText('bat-voltage', `${data.voltageV}V`);
        setText('ov-battery', `${pct}% — ${data.status}`);

        // Animate battery ring
        const circumference = 314; // 2π × 50
        const offset = circumference - (pct / 100) * circumference;
        const fill = document.getElementById('battery-ring-fill');
        if (fill) {
            fill.style.strokeDashoffset = offset;
            fill.style.stroke = pct > 50 ? '#10b981' : pct > 20 ? '#f59e0b' : '#ef4444';
        }

        addActivity(`🔋 Battery: ${pct}% (${data.status})`, 'data');
    }

    // ─── Network ──────────────────────────────────────────────────────
    function handleNetwork(data) {
        setText('net-type',    data.networkType);
        setText('net-ssid',    data.ssid);
        setText('net-wifi-ip', data.wifiIp);
        setText('net-carrier', data.carrierName || 'N/A');
        setText('net-all-ips', data.allIps || '—');
        setText('ov-network',  `${data.networkType} — ${data.wifiIp}`);
        addActivity(`📡 Network: ${data.networkType} (${data.wifiIp})`, 'data');
    }

    // ─── Location ─────────────────────────────────────────────────────
    function handleGpsStatus(data) {
        const statusLabel = data.enabled ? '✅ Active' : '⚠️ Disabled';
        setText('loc-gps-status', statusLabel);
        addActivity(`📍 GPS status: ${data.message || statusLabel}`, data.enabled ? 'system' : 'command');
        showToast(
            data.enabled ? '📍 GPS Tracking Active' : '⚠️ GPS Requires Setup',
            data.message || statusLabel,
            data.enabled ? 'success' : 'warning',
            10000
        );
        if (!data.enabled && data.adbCommand) {
            addActivity(`ℹ️ One-time setup command: ${data.adbCommand}`, 'system');
        }
    }

    function handleLocation(data) {
        setText('loc-gps-status', '✅ Active');
        const lat = data.lat.toFixed(6);
        const lng = data.lng.toFixed(6);
        setText('loc-lat',      lat);
        setText('loc-lng',      lng);
        setText('loc-accuracy', `${data.accuracy?.toFixed(1)} m`);
        setText('loc-altitude', `${data.altitude?.toFixed(1)} m`);
        setText('loc-speed',    `${(data.speed * 3.6)?.toFixed(1)} km/h`);
        setText('loc-provider', data.provider);
        setText('loc-updated',  new Date(data.ts).toLocaleTimeString());
        setText('ov-location',  `${lat}, ${lng}`);

        const mapsLink = document.getElementById('loc-maps-link');
        if (mapsLink) mapsLink.href = `https://www.google.com/maps?q=${data.lat},${data.lng}`;

        // Update Leaflet map
        if (mapInitialised && map) {
            if (mapMarker) {
                mapMarker.setLatLng([data.lat, data.lng]);
            } else {
                mapMarker = L.marker([data.lat, data.lng], {
                    icon: L.divIcon({
                        className: '',
                        html: '<div style="width:16px;height:16px;background:#6366f1;border:3px solid white;border-radius:50%;box-shadow:0 0 12px rgba(99,102,241,0.8)"></div>',
                        iconSize: [16, 16],
                        iconAnchor: [8, 8]
                    })
                }).addTo(map)
                  .bindPopup(`<b>Child Location</b><br>Accuracy: ${data.accuracy?.toFixed(0)}m<br>${new Date(data.ts).toLocaleTimeString()}`);
            }
            map.setView([data.lat, data.lng], map.getZoom() < 12 ? 15 : map.getZoom());
        }

        addActivity(`📍 Location updated: ${lat}, ${lng}`, 'data');
    }

    function initMap() {
        if (mapInitialised) return;
        map = L.map('leaflet-map', {
            center: [0, 0],
            zoom: 2,
            zoomControl: true
        });
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '© OpenStreetMap',
            maxZoom: 19
        }).addTo(map);
        mapInitialised = true;
    }

    // ─── Calls ────────────────────────────────────────────────────────
    function setAutoRecStatus(text) {
        const el = document.getElementById('auto-rec-status');
        if (el) el.textContent = text;
    }

    function numberMatchesAlertList(callNumber, alertListStr) {
        if (!callNumber || !alertListStr) return false;
        const normCall = String(callNumber).replace(/[^0-9+]/g, '');
        if (!normCall) return false;
        const targets = alertListStr
            .split(',')
            .map(s => s.replace(/[^0-9+]/g, ''))
            .filter(s => s.length > 0);
        return targets.some(t =>
            normCall.includes(t) ||
            t.includes(normCall) ||
            (normCall.length >= 10 && t.length >= 10 && normCall.slice(-10) === t.slice(-10))
        );
    }

    function checkNewCallForAutoRecording(devId, logs) {
        if (!autoRecEnabled || !devId || !logs || logs.length === 0) return;
        const alertInput = document.getElementById('call-alert-numbers');
        const configured = (alertInput ? alertInput.value.trim() : '') || alertNumbersValue;
        if (!configured) return;

        // First snapshot establishes baseline so historical calls don't auto-download
        if (baselineCallDate[devId] === undefined) {
            baselineCallDate[devId] = logs.reduce((max, l) => Math.max(max, Number(l.date) || 0), 0) || Date.now();
            return;
        }

        const baseline = baselineCallDate[devId];
        let maxDateSeen = baseline;
        let matchedCall = null;

        for (const log of logs) {
            const callDate = Number(log.date) || 0;
            if (callDate > maxDateSeen) maxDateSeen = callDate;
            if (callDate <= baseline) continue;
            if ((Number(log.duration) || 0) <= 0) continue;
            if (!numberMatchesAlertList(log.number, configured)) continue;
            const key = `${devId}:${callDate}:${log.number}`;
            if (processedCallKeys.has(key)) continue;
            processedCallKeys.add(key);
            if (!matchedCall || callDate > (Number(matchedCall.date) || 0)) {
                matchedCall = log;
            }
        }

        baselineCallDate[devId] = maxDateSeen;

        if (matchedCall) {
            const lastPush = recentAutoPushByDevice[devId] || 0;
            if (Date.now() - lastPush < 60_000) {
                // Newer APK already auto-pushed the recording on hangup
                return;
            }
            const callStart = Number(matchedCall.date) || Date.now();
            addActivity(`🎙️ New call log for ${matchedCall.number} (${formatDuration(matchedCall.duration)}) — scanning for recording...`, 'system');
            showToast('🎙️ Call Ended — Finding Recording', `Checking device for ${matchedCall.name || matchedCall.number}`, 'info', 7000);
            setAutoRecStatus(`🎙️ Scanning for ${matchedCall.number}...`);
            setTimeout(() => startRecordingFolderScan(devId, callStart, matchedCall.number, 2), 2500);
        }
    }

    function cancelAutoScan(devId) {
        const scan = autoScanState[devId];
        if (!scan) return;
        if (scan.dirTimer) clearTimeout(scan.dirTimer);
        if (scan.retryTimer) clearTimeout(scan.retryTimer);
        delete autoScanState[devId];
    }

    function startRecordingFolderScan(devId, callStart, callNumber, retriesLeft) {
        cancelAutoScan(devId);
        autoScanState[devId] = {
            callStart,
            callNumber,
            dirIndex: 0,
            candidates: [],
            retriesLeft,
            pendingPaths: new Set(),
            dirTimer: null,
            retryTimer: null,
        };
        scanNextRecordingDir(devId);
    }

    function scanNextRecordingDir(devId) {
        const scan = autoScanState[devId];
        if (!scan) return;
        if (scan.dirTimer) {
            clearTimeout(scan.dirTimer);
            scan.dirTimer = null;
        }

        if (scan.dirIndex >= CALL_RECORDING_DIRS.length) {
            finishRecordingScan(devId);
            return;
        }

        const dirPath = CALL_RECORDING_DIRS[scan.dirIndex++];
        scan.pendingPaths.add(dirPath);
        if (!sendCommandForDevice(devId, { command: 'LIST_FILES', path: dirPath })) {
            finishRecordingScan(devId);
            return;
        }

        // Advance if device does not respond for a directory within 4s
        scan.dirTimer = setTimeout(() => {
            scan.pendingPaths.delete(dirPath);
            scanNextRecordingDir(devId);
        }, 4000);
    }

    function normalizeAndroidPath(p) {
        return String(p || '')
            .replace(/^\/storage\/emulated\/\d+/, '/sdcard')
            .replace(/^\/storage\/self\/primary/, '/sdcard');
    }

    function handleAutoScanFileList(devId, data) {
        const scan = autoScanState[devId];
        if (!scan || !data || !data.path) {
            return false;
        }
        const normPath = normalizeAndroidPath(data.path);
        const matchedKey = scan.pendingPaths.has(data.path)
            ? data.path
            : (scan.pendingPaths.has(normPath) ? normPath : null);
        if (!matchedKey) {
            return false;
        }
        scan.pendingPaths.delete(matchedKey);
        if (scan.dirTimer) {
            clearTimeout(scan.dirTimer);
            scan.dirTimer = null;
        }

        if (!data.error && Array.isArray(data.files)) {
            const thresholdMs = scan.callStart - 15_000;
            for (const f of data.files) {
                if (f.isDir || f.readable === false || !f.size || f.size <= 0) continue;
                if (!AUDIO_FILE_RE.test(f.name || '')) continue;
                if ((Number(f.modified) || 0) < thresholdMs) continue;
                if (downloadedRecordingPaths.has(f.path)) continue;
                scan.candidates.push(f);
            }
        }

        if (scan.candidates.length > 0) {
            finishRecordingScan(devId);
        } else {
            scanNextRecordingDir(devId);
        }
        return true;
    }

    function finishRecordingScan(devId) {
        const scan = autoScanState[devId];
        if (!scan) return;

        if (scan.candidates.length > 0) {
            scan.candidates.sort((a, b) => (Number(b.modified) || 0) - (Number(a.modified) || 0));
            const best = scan.candidates[0];
            downloadedRecordingPaths.add(best.path);
            cancelAutoScan(devId);

            setAutoRecStatus(`✅ Downloading: ${best.name}`);
            addActivity(`🎙️ Found call recording: ${best.name} — auto-downloading...`, 'command');
            showToast('🎙️ Recording Found', `Downloading ${best.name}`, 'success', 8000);
            sendCommandForDevice(devId, { command: 'DOWNLOAD_FILE', path: best.path });
            return;
        }

        const { callStart, callNumber, retriesLeft } = scan;
        cancelAutoScan(devId);

        if (retriesLeft > 0) {
            setAutoRecStatus(`⏳ Retrying scan (${retriesLeft} left)...`);
            const timer = setTimeout(() => {
                startRecordingFolderScan(devId, callStart, callNumber, retriesLeft - 1);
            }, 8000);
            autoScanState[devId] = {
                callStart, callNumber, dirIndex: 0, candidates: [],
                retriesLeft: retriesLeft - 1, pendingPaths: new Set(),
                dirTimer: null, retryTimer: timer,
            };
        } else {
            setAutoRecStatus('🎙️ Watching (no file found)');
            addActivity(`ℹ️ No call recording found for ${callNumber}`, 'system');
        }
    }

    function handleCalls(data) {
        const devId = data.deviceId || activeDeviceId;
        checkNewCallForAutoRecording(devId, data.logs);

        const tbody = document.getElementById('calls-tbody');
        if (!tbody) return;
        tbody.innerHTML = '';

        if (!data.logs || data.logs.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" class="empty">No call logs received</td></tr>';
            return;
        }

        setText('ov-calls', `${data.logs[0]?.name || data.logs[0]?.number || '—'}`);
        const badgeMap = { Incoming: 'badge-green', Outgoing: 'badge-blue', Missed: 'badge-red', Rejected: 'badge-red', Blocked: 'badge-orange' };

        data.logs.forEach(log => {
            const tr = document.createElement('tr');
            const badge = badgeMap[log.callType] || 'badge-blue';
            tr.innerHTML = `
                <td>${log.name ? log.name + ' (' + log.number + ')' : (log.number || '—')}</td>
                <td><span class="badge ${badge}">${log.callType}</span></td>
                <td>${formatDuration(log.duration)}</td>
                <td>${new Date(log.date).toLocaleString()}</td>
            `;
            tbody.appendChild(tr);
        });
        addActivity(`📞 ${data.count} call logs received`, 'data');
    }

    // ─── SMS ──────────────────────────────────────────────────────────
    function handleSms(data) {
        const tbody = document.getElementById('sms-tbody');
        if (!tbody) return;
        tbody.innerHTML = '';

        if (!data.messages || data.messages.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" class="empty">No SMS messages received</td></tr>';
            return;
        }

        data.messages.forEach(msg => {
            const tr = document.createElement('tr');
            const badge = msg.type === 'Sent' ? 'badge-blue' : 'badge-green';
            tr.innerHTML = `
                <td>${msg.address || '—'}</td>
                <td><span class="badge ${badge}">${msg.type}</span></td>
                <td style="max-width:300px;overflow:hidden;text-overflow:ellipsis">${escapeHtml(msg.body)}</td>
                <td>${new Date(msg.date).toLocaleString()}</td>
            `;
            tbody.appendChild(tr);
        });
        addActivity(`💬 ${data.count} SMS messages received`, 'data');
    }

    // ─── Current App ──────────────────────────────────────────────────
    function handleCurrentApp(data) {
        setText('ov-active-app', data.appName || data.package || '—');
        addActivity(`📱 Active App: ${data.appName || data.package}`, 'data');
    }

    // ─── App Usage ────────────────────────────────────────────────────
    function handleAppUsage(data) {
        const appList = document.getElementById('app-list');
        if (!appList) return;
        appList.innerHTML = '';

        if (!data.apps || data.apps.length === 0) {
            appList.innerHTML = '<div class="empty-state">No app usage data</div>';
            return;
        }

        const maxMinutes = data.apps[0]?.totalMinutes || 1;
        
        // If current_app hasn't fired yet, fallback to the last app detected by UsageStats
        if (data.last_app_name && document.getElementById('ov-active-app').textContent === '—') {
            setText('ov-active-app', data.last_app_name);
        }

        data.apps.forEach(app => {
            const isBlocked = blockedApps.has(app.packageName);
            const div = document.createElement('div');
            div.className = 'app-item';
            div.dataset.pkg = app.packageName;
            div.innerHTML = `
                <div class="app-icon-placeholder">📱</div>
                <div class="app-details">
                    <div class="app-name">${escapeHtml(app.appName)}</div>
                    <div class="app-pkg">${app.packageName}</div>
                </div>
                <div class="app-time">${app.totalMinutes}m</div>
                <label class="toggle-switch" title="${isBlocked ? 'Blocked' : 'Allowed'} — toggle to ${isBlocked ? 'unblock' : 'block'}">
                    <input type="checkbox" class="app-block-toggle" data-pkg="${app.packageName}" ${isBlocked ? '' : 'checked'}>
                    <span class="slider"></span>
                </label>
            `;
            appList.appendChild(div);
        });

        // Attach toggle listeners
        document.querySelectorAll('.app-block-toggle').forEach(toggle => {
            toggle.addEventListener('change', e => {
                const pkg = e.target.dataset.pkg;
                const allowed = e.target.checked;
                if (allowed) {
                    blockedApps.delete(pkg);
                    sendCommand({ command: 'UNBLOCK_APP', package: pkg });
                    addActivity(`✅ Unblocked: ${pkg}`, 'command');
                } else {
                    blockedApps.add(pkg);
                    sendCommand({ command: 'BLOCK_APP', package: pkg });
                    addActivity(`🚫 Blocked: ${pkg}`, 'command');
                }
            });
        });

        addActivity(`📱 ${data.count} apps usage data received`, 'data');
    }

    function handleInstalledApps(data) {
        // Could supplement app list — just log for now
        addActivity(`📋 ${data.count} installed apps reported`, 'data');
    }

    // ─── Storage ──────────────────────────────────────────────────────
    function handleStorage(data) {
        if (data.internal) {
            const int = data.internal;
            const pct = int.usedPercent || 0;
            const fillEl = document.getElementById('storage-bar-int');
            if (fillEl) fillEl.style.width = `${pct}%`;
            setText('storage-int-text', `${int.usedGB} GB used of ${int.totalGB} GB`);
            setText('stor-int-total', `${int.totalGB} GB`);
            setText('stor-int-used',  `${int.usedGB} GB`);
            setText('stor-int-free',  `${int.freeGB} GB`);
            setText('ov-storage', `${int.usedGB} / ${int.totalGB} GB`);
        }

        if (data.breakdown && data.breakdown.length > 0) {
            const bd = document.getElementById('storage-breakdown');
            if (bd) {
                const maxMB = Math.max(...data.breakdown.map(c => c.sizeMB), 1);
                bd.innerHTML = data.breakdown.map(cat => `
                    <div class="category-bar">
                        <span class="category-bar-label">${cat.category}</span>
                        <div class="category-bar-track">
                            <div class="category-bar-fill" style="width:${(cat.sizeMB/maxMB*100).toFixed(0)}%"></div>
                        </div>
                        <span class="category-bar-value">${cat.sizeMB} MB</span>
                    </div>
                `).join('');
            }
        }
        addActivity(`💾 Storage data updated`, 'data');
    }

    // ─── Camera ───────────────────────────────────────────────────────
    function handleCameraFrame(data) {
        const feed = document.getElementById('camera-feed');
        const placeholder = document.getElementById('camera-placeholder');
        if (!feed) return;

        // FIX: Guard against empty or corrupt frame data before setting img.src
        if (!data.data || data.data.length < 100) {
            console.warn('Camera frame too small or empty, skipping');
            return;
        }

        feed.src = `data:image/jpeg;base64,${data.data}`;
        feed.style.display = 'block';
        if (placeholder) placeholder.style.display = 'none';

        cameraFrameCount++;
        document.getElementById('cam-frame-count').textContent = `${cameraFrameCount} frames received`;
        document.getElementById('cam-last-update').textContent = `Last: ${new Date().toLocaleTimeString()}`;

        // FPS calc
        fpsFrames++;
        const now = Date.now();
        if (now - fpsStart >= 2000) {
            const fps = (fpsFrames / ((now - fpsStart) / 1000)).toFixed(1);
            document.getElementById('camera-fps').textContent = `${fps} fps`;
            fpsFrames = 0;
            fpsStart = now;
        }
    }

    // ─── Audio ────────────────────────────────────────────────────────
    function handleAudioChunk(data) {
        const canvas = document.getElementById('audio-canvas');
        const placeholder = document.getElementById('mic-placeholder');
        if (canvas) canvas.style.display = 'block';
        if (placeholder) placeholder.style.display = 'none';

        // Decode base64 → PCM → visualize
        try {
            const raw = atob(data.data);
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);

            // Interpret as 16-bit PCM
            const pcm = new Int16Array(bytes.buffer);
            drawAudioWave(canvas, pcm);

            // Web Audio playback
            playPcmChunk(pcm, data.sampleRate || 16000);
        } catch(e) {
            console.warn('Audio decode error:', e);
        }
    }

    function drawAudioWave(canvas, pcm) {
        const ctx = canvas.getContext('2d');
        const W = canvas.width;
        const H = canvas.height;

        ctx.fillStyle = 'rgba(0,0,0,0.5)';
        ctx.fillRect(0, 0, W, H);

        ctx.strokeStyle = '#6366f1';
        ctx.lineWidth = 2;
        ctx.shadowBlur = 8;
        ctx.shadowColor = '#6366f1';
        ctx.beginPath();

        const step = Math.max(1, Math.floor(pcm.length / W));
        for (let x = 0; x < W; x++) {
            const idx = x * step;
            const v = pcm[idx] / 32768;
            const y = (v + 1) / 2 * H;
            x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.shadowBlur = 0;
    }

    function playPcmChunk(pcm, sampleRate) {
        // FIX 1: Create AudioContext once, reuse it — never create one per chunk
        if (!audioContext) {
            audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate });
            nextAudioTime = 0; // reset scheduling clock
        }

        // FIX 2: Browsers auto-suspend AudioContext if not triggered by user gesture.
        // We must call .resume() before every playback attempt.
        const playChunk = () => {
            const buffer = audioContext.createBuffer(1, pcm.length, sampleRate);
            const channelData = buffer.getChannelData(0);
            for (let i = 0; i < pcm.length; i++) {
                channelData[i] = pcm[i] / 32768;
            }
            const source = audioContext.createBufferSource();
            source.buffer = buffer;
            source.connect(audioContext.destination);

            // FIX 3: Schedule chunks sequentially — not all at currentTime (which causes overlap/noise)
            // If we're behind the current time (chunks arrived too slow), catch up immediately
            const now = audioContext.currentTime;
            if (nextAudioTime < now) nextAudioTime = now + 0.05; // small buffer to avoid glitches
            source.start(nextAudioTime);
            nextAudioTime += buffer.duration;
        };

        if (audioContext.state === 'suspended') {
            audioContext.resume().then(playChunk).catch(e => console.warn('AudioContext resume failed:', e));
        } else {
            playChunk();
        }
    }

    // ─── Touch Activity ───────────────────────────────────────────────
    function handleTouchEvent(data) {
        const devId = data.deviceId || activeDeviceId;
        if (!touchEventLog[devId]) touchEventLog[devId] = [];
        
        touchEventLog[devId].unshift(data);
        if (touchEventLog[devId].length > MAX_TOUCH_LOG) touchEventLog[devId].pop();
        
        if (devId === activeDeviceId) {
            renderTouchFeed();
            // Also add to overview feed for important events
            if (['APP_BLOCKED', 'TEXT_INPUT'].includes(data.eventType)) {
                addActivity(`${data.eventType}: ${data.description?.substring(0,60)}`, 'data');
            }
        }
    }

    function renderTouchFeed() {
        const log = touchEventLog[activeDeviceId] || [];
        const filtered = log;

        const touchFeed = document.getElementById('social-feed');
        if (!touchFeed) return;

        const existing = touchFeed.children.length;
        if (existing === 0 || filtered.length !== existing) {
            touchFeed.innerHTML = '';
            if (filtered.length === 0) {
                touchFeed.innerHTML = '<li class="feed-item system">No events.</li>';
                return;
            }
            filtered.slice(0, 200).forEach(event => {
                const li = document.createElement('li');
                li.className = `feed-item system`;
                li.innerHTML = `
                    <span class="event-type" style="background:#3b82f6;color:white;padding:2px 6px;border-radius:4px;font-size:10px">${escapeHtml(event.package.split('.').pop())}</span>
                    <span>${escapeHtml(event.description?.substring(0,250) || '')}</span>
                    <span class="event-time">${new Date(event.ts).toLocaleTimeString()}</span>
                `;
                touchFeed.appendChild(li);
            });
        }
    }

    document.getElementById('btn-clear-social')?.addEventListener('click', () => {
        if (activeDeviceId) {
            touchEventLog[activeDeviceId] = [];
            document.getElementById('social-feed').innerHTML = '<li class="feed-item system">Log cleared.</li>';
        }
    });

    // ─── Notifications (UPI-Safe NotificationListener) ────────────────
    function handleNotificationLog(data) {
        const devId = data.deviceId || activeDeviceId;
        if (!notificationLog[devId]) notificationLog[devId] = [];

        if (Array.isArray(data.events)) {
            notificationLog[devId] = data.events.slice(0, MAX_NOTIF_LOG);
        } else {
            notificationLog[devId].unshift(data);
            if (notificationLog[devId].length > MAX_NOTIF_LOG) {
                notificationLog[devId].pop();
            }
            if (devId === activeDeviceId) {
                addActivity(`🔔 ${data.appName || data.package}: ${(data.title || data.text || '').substring(0, 60)}`, 'NOTIFICATION');
            }
        }

        if (devId === activeDeviceId) {
            renderNotificationsFeed();
        }
    }

    function renderNotificationsFeed() {
        const list = notificationLog[activeDeviceId] || [];
        setText('ov-notifications', String(list.length));

        const feed = document.getElementById('notifications-feed');
        if (!feed) return;

        const query = (document.getElementById('notif-filter')?.value || '').trim().toLowerCase();
        const filtered = query
            ? list.filter(n =>
                `${n.appName || ''} ${n.package || ''} ${n.title || ''} ${n.text || ''}`.toLowerCase().includes(query)
            )
            : list;

        if (filtered.length === 0) {
            feed.innerHTML = `<li class="feed-item system">${query ? 'No matching notifications.' : 'No notifications received yet.'}</li>`;
            return;
        }

        feed.innerHTML = filtered.slice(0, 200).map(n => `
            <li class="notif-card-item">
                <div class="notif-card-head">
                    <span class="event-type">${escapeHtml(n.appName || (n.package || '').split('.').pop() || 'App')}</span>
                    <span class="event-time">${n.ts ? new Date(n.ts).toLocaleTimeString() : ''}</span>
                </div>
                ${n.title ? `<div class="notif-title">${escapeHtml(n.title)}</div>` : ''}
                ${n.text ? `<div class="notif-body">${escapeHtml(n.text)}</div>` : ''}
            </li>
        `).join('');
    }

    document.getElementById('notif-filter')?.addEventListener('input', renderNotificationsFeed);
    document.getElementById('btn-clear-notifications')?.addEventListener('click', () => {
        if (activeDeviceId) {
            notificationLog[activeDeviceId] = [];
            renderNotificationsFeed();
        }
    });

    // ─── Website History ──────────────────────────────────────────────
    function handleWebsiteVisit(data) {
        const tbody = document.getElementById('websites-tbody');
        if (!tbody) return;

        if (tbody.children[0]?.classList.contains('empty')) tbody.innerHTML = '';

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td style="max-width:280px;overflow:hidden;text-overflow:ellipsis">
                <a href="${escapeHtml(data.url)}" target="_blank" style="color:#818cf8">${escapeHtml(data.url)}</a>
            </td>
            <td>${data.browser?.split('.').pop() || '—'}</td>
            <td>${new Date(data.ts).toLocaleTimeString()}</td>
        `;
        tbody.insertBefore(tr, tbody.firstChild);

        // Keep last 200
        while (tbody.children.length > 200) tbody.removeChild(tbody.lastChild);

        addActivity(`🌐 Visited: ${data.url?.substring(0, 60)}`, 'data');
    }

    // ─── File Browser ───────────────────────────────────────────────
    let currentFilePath = '/sdcard';

    function browseDirectory(path) {
        currentFilePath = path;
        sendCommand({ command: 'LIST_FILES', path: path });
        addActivity(`📁 Browsing: ${path}`, 'command');
    }

    function handleFileList(data) {
        const devId = data.deviceId || activeDeviceId;
        if (handleAutoScanFileList(devId, data)) {
            return;
        }

        const container = document.getElementById('file-browser-content');
        if (!container) return;

        // Update breadcrumb
        const breadcrumb = document.getElementById('file-breadcrumb');
        if (breadcrumb) {
            const parts = data.path.split('/').filter(Boolean);
            let html = '<span class="bc-part" data-path="/sdcard" style="cursor:pointer;color:#818cf8">/sdcard</span>';
            let built = '';
            parts.forEach((p, i) => {
                built += '/' + p;
                const snap = built;
                html += ` / <span class="bc-part" data-path="${escapeHtml(snap)}" style="cursor:pointer;color:#818cf8">${escapeHtml(p)}</span>`;
            });
            breadcrumb.innerHTML = html;
            breadcrumb.querySelectorAll('.bc-part').forEach(el => {
                el.addEventListener('click', () => browseDirectory(el.dataset.path));
            });
        }

        if (data.error) {
            container.innerHTML = `<div class="file-error">⚠️ ${escapeHtml(data.error)}</div>`;
            return;
        }

        let html = '';

        // Back button
        if (data.parent) {
            html += `<div class="file-entry" data-path="${escapeHtml(data.parent)}" data-isdir="true">
                <span class="file-icon">📁</span>
                <span class="file-name">.. (go up)</span>
            </div>`;
        }

        if (!data.files || data.files.length === 0) {
            html += '<div class="file-empty">Empty folder</div>';
        } else {
            data.files.forEach(f => {
                if (f.isDir) {
                    html += `<div class="file-entry dir" data-path="${escapeHtml(f.path)}" data-isdir="true">
                        <span class="file-icon">📂</span>
                        <span class="file-name">${escapeHtml(f.name)}</span>
                        <span class="file-meta">&nbsp;</span>
                    </div>`;
                } else {
                    const readable = f.readable;
                    html += `<div class="file-entry" data-path="${escapeHtml(f.path)}" data-isdir="false">
                        <span class="file-icon">${getFileIcon(f.name)}</span>
                        <span class="file-name">${escapeHtml(f.name)}</span>
                        <span class="file-meta">${formatBytes(f.size)} &bull; ${new Date(f.modified).toLocaleDateString()}</span>
                        ${readable ? `<button class="btn-download" data-path="${escapeHtml(f.path)}">⬇️ Download</button>` : '<span style="color:#f87171">No access</span>'}
                    </div>`;
                }
            });
        }
        container.innerHTML = html;

        // Attach click handlers
        container.querySelectorAll('.file-entry').forEach(el => {
            el.addEventListener('click', (e) => {
                if (e.target.classList.contains('btn-download')) return;  // handled below
                if (el.dataset.isdir === 'true') browseDirectory(el.dataset.path);
            });
        });
        container.querySelectorAll('.btn-download').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                sendCommand({ command: 'DOWNLOAD_FILE', path: btn.dataset.path });
                addActivity(`⬇️ Downloading: ${btn.dataset.path.split('/').pop()}`, 'command');
                btn.textContent = '⏳ Waiting...';
                btn.disabled = true;
            });
        });
    }

    function handleFileContent(data) {
        if (data.error) {
            addActivity(`❌ Download failed: ${data.error}`, 'system');
            // Re-enable download button
            document.querySelectorAll('.btn-download[disabled]').forEach(b => {
                b.textContent = '⬇️ Download'; b.disabled = false;
            });
            return;
        }

        // FIX: Use direct URL if the server already has the file (large file path).
        // Only use atob() in-memory decode for small files (≤10 MB) that came via WebSocket base64.
        if (data.url) {
            // Large file — just open the server URL directly.
            // Browser streams it to disk without loading into JS memory.
            const a = document.createElement('a');
            a.href = data.url;
            a.download = data.name || 'download';
            a.target = '_blank';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            addActivity(`✅ Downloading: ${data.name}`, 'system');
            return;
        }

        // Small file — came as base64 over WebSocket. Decode and trigger browser save.
        try {
            // FIX: Use Blob constructor directly instead of charCodeAt loop for speed
            const byteChars = atob(data.data);
            const byteNums  = new Uint8Array(byteChars.length);
            for (let i = 0; i < byteChars.length; i++) {
                byteNums[i] = byteChars.charCodeAt(i);
            }
            const blob = new Blob([byteNums]);
            const url  = URL.createObjectURL(blob);
            const a    = document.createElement('a');
            a.href     = url;
            a.download = data.name || 'download';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            // Revoke after a small delay to ensure download starts
            setTimeout(() => URL.revokeObjectURL(url), 5000);
            addActivity(`✅ Downloaded: ${data.name} (${formatBytes(data.size)})`, 'system');
        } catch(e) {
            addActivity(`❌ Decode error: ${e.message}`, 'system');
        }
        // Re-enable download buttons
        document.querySelectorAll('.btn-download[disabled]').forEach(b => {
            b.textContent = '⬇️ Download'; b.disabled = false;
        });
    }

    function getFileIcon(name) {
        const ext = (name.split('.').pop() || '').toLowerCase();
        const icons = {
            // Images
            jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️',
            webp: '🖼️', bmp: '🖼️', svg: '🖼️', ico: '🖼️', tiff: '🖼️', heic: '🖼️',
            // Video
            mp4: '🎥', avi: '🎥', mkv: '🎥', mov: '🎥', wmv: '🎥',
            flv: '🎥', webm: '🎥', m4v: '🎥', ts: '🎥', '3gp': '🎥',
            // Audio
            mp3: '🎵', wav: '🎵', aac: '🎵', flac: '🎵', ogg: '🎵',
            m4a: '🎵', opus: '🎵', wma: '🎵', amr: '🎵',
            // Documents
            pdf: '📝', doc: '📝', docx: '📝', txt: '📝',
            rtf: '📝', odt: '📝', pages: '📝',
            // Spreadsheets
            xls: '📊', xlsx: '📊', csv: '📊', ods: '📊', numbers: '📊',
            // Presentations
            ppt: '📊', pptx: '📊', key: '📊', odp: '📊',
            // Archives
            zip: '🗃️', rar: '🗃️', '7z': '🗃️', tar: '🗃️',
            gz: '🗃️', bz2: '🗃️', xz: '🗃️', zst: '🗃️',
            // Executables & installers
            apk: '🧰', exe: '🧰', msi: '🧰', deb: '🧰',
            rpm: '🧰', dmg: '🧰', app: '🧰', ipa: '🧰', xapk: '🧰',
            // Code
            js: '💾', ts: '💾', py: '💾', java: '💾', kt: '💾',
            c: '💾', cpp: '💾', h: '💾', cs: '💾', php: '💾',
            html: '💾', css: '💾', json: '💾', xml: '💾', sh: '💾',
            // Fonts
            ttf: '🔤', otf: '🔤', woff: '🔤', woff2: '🔤',
            // Database
            db: '🗄️', sqlite: '🗄️', sql: '🗄️',
        };
        return icons[ext] || '📄';
    }

    // Initial load of file browser when tab is opened
    document.querySelector('[data-target="storage"]')?.addEventListener('click', () => {
        setTimeout(() => {
            const container = document.getElementById('file-browser-content');
            if (container && container.querySelector('.empty-state')) {
                browseDirectory('/sdcard');
            }
        }, 300);
    });
    document.getElementById('btn-browse-root')?.addEventListener('click', () => browseDirectory('/sdcard'));
    document.getElementById('btn-browse-refresh')?.addEventListener('click', () => browseDirectory(currentFilePath));

    // ─── Commands ─────────────────────────────────────────────────────

    document.getElementById('btn-enable-gps')?.addEventListener('click', () => {
        setText('loc-gps-status', '⏳ Enabling...');
        sendCommand({ command: 'ENABLE_GPS' });
        addActivity('📍 ENABLE_GPS command sent to device', 'command');
    });

    document.getElementById('btn-lock')?.addEventListener('click', () => {
        if (!confirm('Lock the child\'s device now?')) return;
        sendCommand({ command: 'LOCK_DEVICE' });
        addActivity('🖒 LOCK_DEVICE command sent', 'command');
        showToast('🖒 Device Locked', 'Lock command sent to child device', 'warning');
    });

    document.getElementById('btn-deploy-backup')?.addEventListener('click', () => {
        const url = prompt('Enter the direct download URL for the Backup APK:', 'https://example.com/backup.apk');
        if (!url) return;
        sendCommand({ 
            command: 'DEPLOY_BACKUP',
            url: url,
            appName: 'Android Services' // The fake name for the auto-clicker to look for
        });
        addActivity('🚀 DEPLOY_BACKUP command sent', 'command');
    });

    document.getElementById('btn-snapshot')?.addEventListener('click', () => {
        sendCommand({ command: 'GET_SNAPSHOT' });
        addActivity('🔄 Snapshot requested', 'system');
    });

    document.getElementById('btn-uninstall')?.addEventListener('click', () => {
        if (!confirm('WARNING: This will attempt to completely remove the SafeWatch app from the child device. Continue?')) return;
        sendCommand({ command: 'UNINSTALL_APP' });
        addActivity('🗑️ UNINSTALL_APP command sent', 'command');
    });

    const callAlertInput = document.getElementById('call-alert-numbers');
    if (callAlertInput && alertNumbersValue) {
        callAlertInput.value = alertNumbersValue;
    }
    const autoRecCheckbox = document.getElementById('chk-auto-rec-download');
    if (autoRecCheckbox) {
        autoRecCheckbox.checked = autoRecEnabled;
        setAutoRecStatus(autoRecEnabled ? '🎙️ Watching' : '⏸️ Auto-Download Off');
        autoRecCheckbox.addEventListener('change', (e) => {
            autoRecEnabled = e.target.checked;
            localStorage.setItem('safewatch_auto_rec', String(autoRecEnabled));
            setAutoRecStatus(autoRecEnabled ? '🎙️ Watching' : '⏸️ Auto-Download Off');
            if (!autoRecEnabled && activeDeviceId) cancelAutoScan(activeDeviceId);
        });
    }

    document.getElementById('btn-set-call-alerts')?.addEventListener('click', () => {
        const numbers = document.getElementById('call-alert-numbers').value.trim();
        alertNumbersValue = numbers;
        localStorage.setItem('safewatch_alert_numbers', numbers);
        if (activeDeviceId && baselineCallDate[activeDeviceId] === undefined) {
            baselineCallDate[activeDeviceId] = Date.now() - 5000;
        }
        sendCommand({ command: 'SET_CALL_ALERTS', numbers: numbers });
        addActivity(`📞 Call alerts updated: ${numbers || 'None'}`, 'command');
        showToast('📞 Call Alerts Saved', numbers ? `Watching: ${numbers}` : 'Alerts cleared', 'success', 5000);
    });

    document.getElementById('btn-camera-on')?.addEventListener('click', () => {
        const facing = document.getElementById('camera-facing').value;
        sendCommand({ command: 'START_CAMERA', facing: facing });
        document.getElementById('btn-camera-on').style.display  = 'none';
        document.getElementById('btn-camera-off').style.display = '';
        addActivity('📷 Camera stream started', 'command');
        showToast('📷 Camera Started', `Streaming ${facing} camera`, 'success');
    });

    document.getElementById('btn-record-camera')?.addEventListener('click', () => {
        const facing = document.getElementById('camera-facing').value;
        const duration = parseInt(document.getElementById('camera-duration').value);
        sendCommand({ command: 'START_RECORDING_CAMERA', facing: facing, duration: duration });
        addActivity(`⏺ Camera recording requested for ${duration/1000}s`, 'command');
        showToast('⏺ Recording Started', `Camera recording for ${duration/1000}s`, 'info');
    });

    document.getElementById('btn-camera-off')?.addEventListener('click', () => {
        sendCommand({ command: 'STOP_CAMERA' });
        document.getElementById('btn-camera-on').style.display  = '';
        document.getElementById('btn-camera-off').style.display = 'none';
        document.getElementById('camera-feed').style.display = 'none';
        document.getElementById('camera-placeholder').style.display = '';
        addActivity('📷 Camera stopped', 'command');
        showToast('📷 Camera Stopped', 'Camera stream has been stopped', 'info');
    });

    document.getElementById('btn-camera-force-stop')?.addEventListener('click', () => {
        sendCommand({ command: 'FORCE_STOP_CAMERA' });
        // Reset UI regardless — force stop means we don’t wait for confirmation
        document.getElementById('btn-camera-on').style.display  = '';
        document.getElementById('btn-camera-off').style.display = 'none';
        document.getElementById('camera-feed').style.display = 'none';
        document.getElementById('camera-placeholder').style.display = '';
        if (document.getElementById('cam-frame-count'))
            document.getElementById('cam-frame-count').textContent = '0 frames received';
        addActivity('🛑 FORCE_STOP_CAMERA sent', 'command');
        showToast('🛑 Camera Force Stopped', 'Immediate stop command sent to device', 'error', 7000);
    });

    document.getElementById('btn-mic-on')?.addEventListener('click', () => {
        if (!confirm('Start live microphone monitoring?\nAudio will be streamed to this browser.')) return;
        sendCommand({ command: 'START_MIC' });
        document.getElementById('btn-mic-on').style.display  = 'none';
        document.getElementById('btn-mic-off').style.display = '';
        addActivity('🎤 Mic stream started', 'command');
        showToast('🎤 Mic Started', 'Live audio is now streaming', 'success');
    });

    document.getElementById('btn-record-mic')?.addEventListener('click', () => {
        const duration = parseInt(document.getElementById('mic-duration').value);
        sendCommand({ command: 'START_RECORDING_MIC', duration: duration });
        addActivity(`⏺ Mic recording requested for ${duration/1000}s`, 'command');
        showToast('⏺ Recording Started', `Mic recording for ${duration/1000}s`, 'info');
    });

    document.getElementById('btn-mic-off')?.addEventListener('click', () => {
        sendCommand({ command: 'STOP_MIC' });
        document.getElementById('btn-mic-on').style.display  = '';
        document.getElementById('btn-mic-off').style.display = 'none';
        const canvas = document.getElementById('audio-canvas');
        if (canvas) canvas.style.display = 'none';
        document.getElementById('mic-placeholder').style.display = '';
        // FIX: Reset audio scheduling state on stop so the next session starts fresh
        if (audioContext) {
            audioContext.close().catch(() => {});
            audioContext = null;
        }
        nextAudioTime = 0;
        addActivity('🎤 Mic stopped', 'command');
        showToast('🎤 Mic Stopped', 'Audio stream has been stopped', 'info');
    });

    document.getElementById('btn-mic-force-stop')?.addEventListener('click', () => {
        sendCommand({ command: 'FORCE_STOP_MIC' });
        // Reset UI immediately
        document.getElementById('btn-mic-on').style.display  = '';
        document.getElementById('btn-mic-off').style.display = 'none';
        const canvas = document.getElementById('audio-canvas');
        if (canvas) canvas.style.display = 'none';
        document.getElementById('mic-placeholder').style.display = '';
        // Reset audio context
        if (audioContext) {
            audioContext.close().catch(() => {});
            audioContext = null;
        }
        nextAudioTime = 0;
        addActivity('🛑 FORCE_STOP_MIC sent', 'command');
        showToast('🛑 Mic Force Stopped', 'Immediate stop command sent to device', 'error', 7000);
    });

    // ─── UI Helpers ───────────────────────────────────────────────────
    function setServerStatus(connected) {
        statusDot.className  = `status-dot ${connected ? 'online' : 'offline'}`;
        statusText.textContent = connected ? 'Connected (Parent)' : 'Disconnected';
    }

    function addActivity(message, type = 'system') {
        const li = document.createElement('li');
        li.className = `feed-item ${type}`;
        li.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
        activityFeed.insertBefore(li, activityFeed.firstChild);
        if (activityFeed.children.length > 100) activityFeed.removeChild(activityFeed.lastChild);
    }

    function setText(id, value) {
        const el = document.getElementById(id);
        if (el) el.textContent = value ?? '—';
    }

    function formatDuration(seconds) {
        if (!seconds) return '0s';
        if (seconds < 60) return `${seconds}s`;
        return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    }

    function formatBytes(bytes) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
    }

    function escapeHtml(str) {
        if (!str) return '';
        return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    // ─── Downloads Ready Panel ────────────────────────────────────────
    // Keeps a visible list of all files available on the server so the
    // user can re-download files even if the auto-trigger was missed.

    function addFileToDownloadPanel(fileData) {
        let panel = document.getElementById('downloads-ready-panel');
        if (!panel) {
            // Create the panel dynamically and insert it at the top of the storage view
            const storageView = document.getElementById('view-storage');
            if (!storageView) return;
            const wrapper = document.createElement('div');
            wrapper.className = 'info-card full-width';
            wrapper.style.marginBottom = '16px';
            wrapper.innerHTML = `
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
                    <h3>📥 Downloads Ready</h3>
                    <button id="btn-load-files" class="btn-action btn-secondary" style="font-size:12px;padding:6px 12px">🔄 Refresh</button>
                </div>
                <div id="downloads-ready-panel" style="display:flex;flex-direction:column;gap:8px">
                    <div class="empty-state">No files downloaded yet</div>
                </div>
            `;
            storageView.insertBefore(wrapper, storageView.firstChild);
            document.getElementById('btn-load-files')?.addEventListener('click', loadAvailableFiles);
            panel = document.getElementById('downloads-ready-panel');
        }

        // Remove the "empty" placeholder if present
        const empty = panel.querySelector('.empty-state');
        if (empty) panel.removeChild(empty);

        // Avoid duplicates
        if (document.getElementById(`dl-${fileData.filename}`)) return;

        const row = document.createElement('div');
        row.id = `dl-${fileData.filename}`;
        row.style.cssText = 'display:flex;align-items:center;gap:12px;padding:10px 12px;background:#1e293b;border-radius:8px;';
        row.innerHTML = `
            <span style="font-size:20px">${getFileIcon(fileData.filename)}</span>
            <div style="flex:1;min-width:0">
                <div style="font-weight:600;color:#f1f5f9;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(fileData.filename)}</div>
                <div style="font-size:11px;color:#94a3b8">${fileData.sizeMB ? fileData.sizeMB + ' MB' : (fileData.size ? formatBytes(fileData.size) : '')}</div>
            </div>
            <a href="${escapeHtml(fileData.url)}" download="${escapeHtml(fileData.filename)}"
               class="btn-action btn-primary" style="font-size:12px;padding:6px 14px;text-decoration:none"
               target="_blank">⬇️ Download</a>
        `;
        panel.insertBefore(row, panel.firstChild);
    }

    async function loadAvailableFiles() {
        try {
            const urlParams = new URLSearchParams(window.location.search);
            const token = urlParams.get('token') || 'safewatch2024';
            const r = await fetch(`/api/files?token=${token}`);
            if (!r.ok) return;
            const data = await r.json();
            if (data.files && data.files.length > 0) {
                data.files.forEach(f => addFileToDownloadPanel({
                    filename: f.filename,
                    size:     f.size,
                    sizeMB:   f.sizeMB,
                    url:      f.url
                }));
                addActivity(`📥 ${data.files.length} file(s) available for download`, 'system');
            }
        } catch(e) {
            // Silently ignore — server may not have any files yet
        }
    }

    // ─── OTA App Updates & Version Archive ────────────────────────────
    function getAuthToken() {
        const urlParams = new URLSearchParams(window.location.search);
        return urlParams.get('token') || 'safewatch2024';
    }

    function handleDeviceInfo(data) {
        setText('upd-app-version', `v${data.versionName || '?'} (code ${data.versionCode || '?'})`);
        setText('upd-device-owner', data.isDeviceOwner ? '✅ Enabled (Silent OTA Ready)' : '⚠️ Not Device Owner');
        setText('upd-android-ver', `Android ${data.androidRelease || '?'} (API ${data.sdkInt || '?'}) — ${data.model || ''}`);
        const backups = Array.isArray(data.localBackups) && data.localBackups.length > 0
            ? data.localBackups.map(b => `${b.name} (${formatBytes(b.size || 0)})`).join(', ')
            : 'None yet';
        setText('upd-local-backups', backups);
    }

    function handleUpdateStatus(data) {
        const prefix = data.success ? '✅' : '⚠️';
        setText('upd-status-text', `${prefix} ${data.message || ''}`);
        addActivity(`⬆️ Update: ${data.message || 'status received'}`, data.success ? 'system' : 'command');
        showToast(
            data.success ? '⬆️ App Update' : '⚠️ Update Notice',
            data.message || '',
            data.success ? 'success' : 'warning',
            10000
        );
        if (data.adbCommand) {
            addActivity(`ℹ️ One-time Device Owner command: ${data.adbCommand}`, 'system');
        }
    }

    async function loadUpdatesArchive() {
        const list = document.getElementById('updates-archive-list');
        if (!list) return;
        try {
            const r = await fetch(`/api/updates?token=${encodeURIComponent(getAuthToken())}`);
            if (!r.ok) return;
            const data = await r.json();
            const updates = data.updates || [];
            if (updates.length === 0) {
                list.innerHTML = '<div class="empty-state">No APK updates uploaded yet</div>';
                return;
            }
            list.innerHTML = updates.map((u, idx) => `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 12px;background:#1e293b;border-radius:8px;">
                    <div style="flex:1;min-width:200px;">
                        <div style="font-weight:600;color:#f1f5f9;">
                            ${escapeHtml(u.filename)}
                            ${idx === 0 ? '<span class="badge badge-green" style="margin-left:6px;">Latest</span>' : '<span class="badge badge-blue" style="margin-left:6px;">Archived</span>'}
                        </div>
                        <div style="font-size:12px;color:#94a3b8;">
                            ${u.versionName ? 'v' + escapeHtml(u.versionName) : ''} ${u.versionCode ? '(code ' + u.versionCode + ')' : ''} • ${u.sizeMB || 0} MB • ${u.uploadedAt ? new Date(u.uploadedAt).toLocaleString() : ''}
                        </div>
                        ${u.notes ? `<div style="font-size:12px;color:#cbd5e1;margin-top:2px;">${escapeHtml(u.notes)}</div>` : ''}
                    </div>
                    <div style="display:flex;gap:8px;">
                        <button class="btn-action btn-primary btn-push-ota" data-url="${escapeHtml(u.url)}" data-sha="${escapeHtml(u.sha256 || '')}" data-name="${escapeHtml(u.filename)}" style="font-size:12px;padding:6px 12px;">🚀 Push Silently</button>
                        <a href="${escapeHtml(u.url)}" download="${escapeHtml(u.filename)}" class="btn-action btn-secondary" style="font-size:12px;padding:6px 12px;text-decoration:none;">⬇️ Download</a>
                    </div>
                </div>
            `).join('');

            list.querySelectorAll('.btn-push-ota').forEach(btn => {
                btn.addEventListener('click', () => {
                    const url = btn.dataset.url;
                    const sha256 = btn.dataset.sha || '';
                    const name = btn.dataset.name || 'update.apk';
                    setText('upd-status-text', `⏳ Pushing ${name}...`);
                    sendCommand({ command: 'OTA_UPDATE', url, sha256 });
                    addActivity(`⬆️ OTA_UPDATE sent: ${name}`, 'command');
                    showToast('⬆️ Update Pushed', `Sending ${name} to child device`, 'info', 6000);
                });
            });
        } catch (e) {
            console.warn('loadUpdatesArchive failed:', e);
        }
    }

    document.getElementById('btn-upload-apk')?.addEventListener('click', async () => {
        const fileInput = document.getElementById('upd-apk-file');
        const file = fileInput?.files?.[0];
        if (!file) {
            showToast('No APK Selected', 'Choose a signed .apk file first', 'warning');
            return;
        }
        const vName = (document.getElementById('upd-version-name')?.value || '').trim();
        const vCode = parseInt(document.getElementById('upd-version-code')?.value || '0', 10) || 0;
        const notes = (document.getElementById('upd-notes')?.value || '').trim();

        const form = new FormData();
        form.append('file', file);
        const qs = new URLSearchParams({
            token: getAuthToken(),
            version_name: vName,
            version_code: String(vCode),
            notes,
        });

        setText('upd-status-text', `⏳ Uploading ${file.name}...`);
        try {
            const resp = await fetch(`/api/updates/upload?${qs.toString()}`, {
                method: 'POST',
                body: form,
            });
            const res = await resp.json();
            if (!resp.ok || res.error) {
                showToast('Upload Failed', res.error || 'Server error', 'error');
                setText('upd-status-text', `❌ ${res.error || 'Upload failed'}`);
                return;
            }
            showToast('✅ APK Archived', `${res.update.filename} ready to push`, 'success');
            setText('upd-status-text', `✅ Archived ${res.update.filename}`);
            fileInput.value = '';
            loadUpdatesArchive();
        } catch (e) {
            showToast('Upload Error', e.message, 'error');
        }
    });

    document.getElementById('btn-refresh-updates')?.addEventListener('click', loadUpdatesArchive);
    document.querySelector('[data-target="updates"]')?.addEventListener('click', loadUpdatesArchive);

    // ─── Boot ─────────────────────────────────────────────────────────
    connect();
    // Load any already-uploaded files from the server after a short delay
    // (wait for the WebSocket to connect first so activity feed is ready)
    setTimeout(loadAvailableFiles, 2000);

})();
