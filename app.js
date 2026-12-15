// OSMTimeMachine - Client-side application
// All logic runs in the browser for GitHub Pages deployment

// Global state
let map = null;
let currentLayer = null;
let coordinates = [];
let slider = null;
let tagsViewMode = 'list'; // 'list' or 'json'

// Free public Overpass servers with history (attic) data and CORS, tried in order. Others on
// https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances lack attic data or need a key.
const OVERPASS_SERVERS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
];
const OVERPASS_RETRY_DELAY_MS = 5000;

// Below this zoom a click covers too much ground for a useful feature list
const MIN_SELECT_ZOOM = 16;

// Keys used to describe an unnamed feature in the selection list
const LABEL_KEYS = ['building', 'highway', 'amenity', 'shop', 'landuse', 'leisure',
    'natural', 'waterway', 'railway', 'tourism', 'man_made'];

// Color palette for polygons
const colorPalette = [
    '#667eea', '#764ba2', '#f093fb', '#f5576c',
    '#4facfe', '#00f2fe', '#43e97b', '#38f9d7',
    '#fa709a', '#fee140', '#30cfd0', '#330867'
];

// DOM elements
const searchForm = document.getElementById('searchForm');
const wayIdInput = document.getElementById('wayIdInput');
const loadingOverlay = document.getElementById('loadingOverlay');
const errorAlert = document.getElementById('errorAlert');
const errorMessage = document.getElementById('errorMessage');
const emptyState = document.getElementById('emptyState');
const mapContainer = document.getElementById('mapContainer');
const wayBadgeContainer = document.getElementById('wayBadgeContainer');
const wayIdDisplay = document.getElementById('wayIdDisplay');
const osmLink = document.getElementById('osmLink');
const historyContent = document.getElementById('historyContent');
const submitBtn = document.getElementById('submitBtn');
const loadingText = loadingOverlay.querySelector('.loading-text');

/**
 * Validate way ID input
 */
function validateWayId(wayId) {
    if (!wayId || !wayId.trim()) {
        return { valid: false, error: 'Way ID is required' };
    }

    const trimmedId = wayId.trim();
    const wayIdInt = parseInt(trimmedId, 10);

    if (isNaN(wayIdInt)) {
        return { valid: false, error: 'Way ID must be a valid number' };
    }

    if (wayIdInt <= 0) {
        return { valid: false, error: 'Way ID must be a positive number' };
    }

    return { valid: true, wayId: wayIdInt };
}

/**
 * Show error message
 */
function showError(message) {
    errorMessage.textContent = message;
    errorAlert.classList.remove('hidden');
}

/**
 * Hide error message
 */
function hideError() {
    errorAlert.classList.add('hidden');
}

/**
 * Show loading overlay
 */
function showLoading(text) {
    loadingText.textContent = text;
    loadingOverlay.classList.add('active');
}

/**
 * Hide loading overlay
 */
function hideLoading() {
    loadingOverlay.classList.remove('active');
}

/**
 * Fetch way history from Overpass API
 */
function fetchWayHistory(wayId) {
    // Only the way's own geometry is used, so member nodes and timeline rows are not requested.
    // No [timeout:...]: a long history can take ~60 s, and the server default is 180 s.
    return runOverpass(`
        [out:json];
        timeline(way,${wayId});
        foreach(
            retro(u(t["created"]))
            (
                way(${wayId}); out meta geom;
            );
        );
    `);
}

/**
 * Fetch current ways near a point, plus way-based areas that contain it
 */
function fetchWaysAt(latlng) {
    const point = `${latlng.lat.toFixed(6)},${latlng.lng.toFixed(6)}`;
    return runOverpass(`
        [out:json][timeout:25];
        is_in(${point})->.a;
        (way(around:10,${point}); way(pivot.a););
        out tags geom;
    `);
}

/**
 * Send a query to the Overpass API, falling back to the next server and retrying once.
 * Busy servers answer 502/429 ("at capacity"), which usually clears within seconds.
 */
async function runOverpass(overpassQuery) {
    let lastError = null;

    for (let round = 0; round < 2; round++) {
        if (round > 0) {
            await new Promise(resolve => setTimeout(resolve, OVERPASS_RETRY_DELAY_MS));
        }

        for (const url of OVERPASS_SERVERS) {
            try {
                return { success: true, data: await queryOverpassServer(url, overpassQuery) };
            } catch (error) {
                console.warn(`Overpass server ${url} failed:`, error);
                lastError = error;
            }
        }
    }

    return {
        success: false,
        error: 'The public Overpass servers are busy or unreachable. Check your connection and try again in a minute. ' +
            `(Last error: ${lastError.message})`
    };
}

/**
 * Query one Overpass server; throws on any failure so the caller can try the next one
 */
async function queryOverpassServer(url, overpassQuery) {
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `data=${encodeURIComponent(overpassQuery)}`,
    });

    if (!response.ok) {
        throw new Error(`API request failed with status ${response.status}`);
    }

    // A broken server can answer 200 with an XHTML error page; json() then throws and we move on
    const data = await response.json();

    if (!data || typeof data !== 'object' || !data.elements) {
        throw new Error('Invalid response structure from API');
    }

    // Overpass reports timeouts and memory limits as a remark on a 200 response with partial data
    if (data.remark && /error/i.test(data.remark)) {
        throw new Error(`Overpass API could not finish the query: ${data.remark}`);
    }

    return data;
}

/**
 * Process API response into coordinates
 */
function processWayData(data) {
    const coords = [];

    if (!data || !data.elements) {
        return coords;
    }

    for (const element of data.elements) {
        if (element.type === 'way' && element.geometry && element.geometry.length > 0) {
            coords.push({
                geometry: element.geometry,
                version: element.version || 'Unknown',
                timestamp: element.timestamp || 'Unknown',
                user: element.user || 'Unknown',
                tags: element.tags || {}
            });
        }
    }

    return coords;
}

/**
 * Initialize map
 */
function initializeMap() {
    map = L.map('map').setView([20, 0], 2);

    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: 'Map data &copy; <a href="https://www.openstreetmap.org/">OpenStreetMap</a> contributors',
        maxZoom: 20,
        maxNativeZoom: 19,
    }).addTo(map);

    map.on('click', handleMapClick);
}

/**
 * Draw a way: a polygon when it is closed, a line otherwise
 */
function wayLayer(geometry, style) {
    const latlngs = geometry.map(point => [point.lat, point.lon]);
    const first = geometry[0];
    const last = geometry[geometry.length - 1];
    const closed = geometry.length > 2 && first.lat === last.lat && first.lon === last.lon;
    return closed ? L.polygon(latlngs, style) : L.polyline(latlngs, style);
}

/**
 * Describe a way for the selection list, e.g. "Tour Eiffel · building=tower · #5013364"
 */
function featureLabel(way) {
    const tags = way.tags || {};
    const key = LABEL_KEYS.find(k => tags[k]);
    const kind = key ? `${key}=${tags[key]}` : null;
    return [tags.name, kind, `#${way.id}`].filter(Boolean).join(' · ');
}

/**
 * List the ways at the clicked point and let the user pick one
 */
async function handleMapClick(event) {
    hideError();

    if (map.getZoom() < MIN_SELECT_ZOOM) {
        L.popup()
            .setLatLng(event.latlng)
            .setContent('Zoom in further to select a feature.')
            .openOn(map);
        return;
    }

    showLoading('Finding features here...');
    const result = await fetchWaysAt(event.latlng);
    hideLoading();

    if (!result.success) {
        showError(result.error);
        return;
    }

    // Named features first, then smallest first. Degree area is only used to rank ways at one spot.
    const rank = way => {
        const bounds = L.latLngBounds(way.geometry.map(point => [point.lat, point.lon]));
        const named = way.tags && way.tags.name ? 0 : 1;
        return [named, (bounds.getNorth() - bounds.getSouth()) * (bounds.getEast() - bounds.getWest())];
    };
    const ways = result.data.elements
        .filter(el => el.type === 'way' && el.geometry && el.geometry.length > 0)
        .map(way => ({ way, rank: rank(way) }))
        .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1])
        .map(entry => entry.way);

    const popup = L.popup({ maxHeight: 260 }).setLatLng(event.latlng);

    if (ways.length === 0) {
        popup.setContent('No features found here.').openOn(map);
        return;
    }

    const outlines = L.layerGroup();
    const list = document.createElement('div');
    list.className = 'feature-list';
    const heading = document.createElement('div');
    heading.className = 'feature-list-title';
    heading.textContent = 'Select a feature';
    list.append(heading);

    for (const way of ways) {
        const outline = wayLayer(way.geometry, {
            color: '#f5576c', weight: 2, dashArray: '4 4', fillOpacity: 0.05, interactive: false
        }).addTo(outlines);
        const highlight = on => outline.setStyle({ weight: on ? 5 : 2, fillOpacity: on ? 0.25 : 0.05 });

        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'feature-option';
        option.textContent = featureLabel(way);
        option.addEventListener('mouseenter', () => highlight(true));
        option.addEventListener('mouseleave', () => highlight(false));
        option.addEventListener('focus', () => highlight(true));
        option.addEventListener('blur', () => highlight(false));
        option.addEventListener('click', () => {
            map.closePopup();
            wayIdInput.value = way.id;
            searchForm.requestSubmit();
        });
        list.append(option);
    }

    popup.setContent(list).openOn(map);
    outlines.addTo(map);
    popup.on('remove', () => outlines.remove());
}

/**
 * Format timestamp to human-readable format
 */
function formatTimestamp(timestamp) {
    if (!timestamp || timestamp === 'Unknown') {
        return 'Unknown';
    }

    try {
        const date = new Date(timestamp);
        return date.toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    } catch (e) {
        return timestamp;
    }
}

/**
 * Escape HTML characters to prevent XSS
 */
function escapeHTML(str) {
    if (typeof str !== 'string') {
        str = String(str);
    }
    return str.replace(/[&<>'"]/g, 
        tag => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            "'": '&#39;',
            '"': '&quot;'
        }[tag] || tag)
    );
}

/**
 * Toggle the view mode for OSM tags between badged list and JSON string
 */
function toggleTagsView() {
    tagsViewMode = tagsViewMode === 'list' ? 'json' : 'list';
    
    const tagsList = document.getElementById('tagsListContainer');
    const tagsJson = document.getElementById('tagsJsonContainer');
    const btn = document.getElementById('toggleTagsViewBtn');

    if (!tagsList || !tagsJson || !btn) return;

    if (tagsViewMode === 'json') {
        tagsList.classList.add('hidden');
        tagsJson.classList.remove('hidden');
        btn.textContent = '🏷️ View Badges';
    } else {
        tagsList.classList.remove('hidden');
        tagsJson.classList.add('hidden');
        btn.textContent = '📄 View JSON';
    }
}

/**
 * Create an element with a class and plain-text content
 */
function textElement(tag, className, text) {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
}

/**
 * Create one labelled box of the history grid
 */
function historyItem(label, valueElement, extraClass = '') {
    const item = textElement('div', `history-item ${extraClass}`, '');
    item.append(textElement('div', 'history-item-label', label), valueElement);
    return item;
}

/**
 * Update history display.
 * Built with textContent: tags and user names are user-edited OSM data and must not be parsed as HTML.
 */
function updateHistory(index) {
    const coord = coordinates[index];

    // Build tags HTML
    let tagsHTML = '';
    if (coord.tags && Object.keys(coord.tags).length > 0) {
        const showJson = (tagsViewMode === 'json');
        const tagElements = Object.entries(coord.tags)
            .map(([key, value]) => `<span class="tag">${escapeHTML(key)}: ${escapeHTML(value)}</span>`)
            .join('');
        const jsonContent = escapeHTML(JSON.stringify(coord.tags, null, 2));

        tagsHTML = `
            <div class="history-item tags-container">
                <div class="tags-header">
                    <div class="history-item-label" style="margin-bottom: 0;">Tags</div>
                    <button type="button" id="toggleTagsViewBtn" class="btn-toggle">
                        ${showJson ? '🏷️ View Badges' : '📄 View JSON'}
                    </button>
                </div>
                <div class="tag-list ${showJson ? 'hidden' : ''}" id="tagsListContainer">${tagElements}</div>
                <pre class="tags-json ${showJson ? '' : 'hidden'}" id="tagsJsonContainer"><code>${jsonContent}</code></pre>
            </div>
        `;
    const tags = Object.entries(coord.tags);

    let tagsValue;
    if (tags.length > 0) {
        tagsValue = textElement('div', 'tag-list', '');
        tagsValue.append(...tags.map(([key, value]) => textElement('span', 'tag', `${key}: ${value}`)));
    } else {
        tagsHTML = `
            <div class="history-item tags-container">
                <div class="tags-header">
                    <div class="history-item-label" style="margin-bottom: 0;">Tags</div>
                </div>
                <div class="history-item-value" style="color: var(--text-muted);">No tags</div>
            </div>
        `;
        tagsValue = textElement('div', 'history-item-value', 'No tags');
        tagsValue.style.color = 'var(--text-muted)';
    }

    historyContent.replaceChildren(
        historyItem('Version', textElement('div', 'history-item-value', coord.version)),
        historyItem('Timestamp', textElement('div', 'history-item-value', formatTimestamp(coord.timestamp))),
        historyItem('Editor', textElement('div', 'history-item-value', coord.user || 'Unknown')),
        historyItem('Tags', tagsValue, 'tags-container')
    );
}

/**
 * Create and initialize slider
 */
function initializeSlider() {
    const sliderElement = document.getElementById('slider');

    if (slider) {
        slider.destroy();
    }

    const maxVersion = coordinates.length;

    slider = noUiSlider.create(sliderElement, {
        start: 1,
        range: {
            'min': 1,
            'max': maxVersion,
        },
        step: 1,
        connect: "lower",
        pips: {
            mode: 'steps',
            stepped: true,
            density: maxVersion > 20 ? 5 : 2
        },
        tooltips: {
            to: function (value) {
                return 'v' + Math.round(value);
            }
        }
    });

    // Redraw the way on slider change. noUiSlider also fires 'update' on bind, which draws version 1.
    // The view is fitted once in displayWayData, so dragging does not re-zoom on every step.
    slider.on('update', function (values, handle) {
        const index = Math.round(values[handle]) - 1;

        updateHistory(index);

        if (currentLayer) {
            map.removeLayer(currentLayer);
        }

        const color = colorPalette[index % colorPalette.length];
        currentLayer = wayLayer(coordinates[index].geometry, {
            color: color,
            fillColor: color,
            fillOpacity: 0.4,
            weight: 3
        }).addTo(map);
    });
}

/**
 * Display way data on the map
 */
function displayWayData(wayId) {
    // Show UI elements
    emptyState.classList.add('hidden');
    wayBadgeContainer.classList.remove('hidden');
    mapContainer.classList.remove('hidden');

    // Update badge
    wayIdDisplay.textContent = wayId;
    osmLink.href = `https://www.openstreetmap.org/way/${wayId}`;

    // Fit the view to every version so the whole history stays in frame while scrubbing
    const allPoints = coordinates.flatMap(coord => coord.geometry.map(point => [point.lat, point.lon]));
    map.fitBounds(L.latLngBounds(allPoints), { padding: [50, 50] });

    // Initialize slider; its first 'update' draws version 1 and fills the history panel
    initializeSlider();
}

/**
 * Handle form submission
 */
async function handleSubmit(event) {
    event.preventDefault();

    // A history query can take a minute; ignore repeat submits (e.g. Enter) while one runs
    if (submitBtn.disabled) {
        return;
    }

    hideError();

    const wayId = wayIdInput.value;

    // Validate input
    const validation = validateWayId(wayId);
    if (!validation.valid) {
        showError(validation.error);
        return;
    }

    // Show loading
    showLoading('Fetching way history (long histories can take a minute)...');
    submitBtn.disabled = true;

    // Fetch data
    const result = await fetchWayHistory(validation.wayId);

    submitBtn.disabled = false;
    hideLoading();

    if (!result.success) {
        showError(result.error);
        return;
    }

    // Process data
    coordinates = processWayData(result.data);

    if (coordinates.length === 0) {
        showError(
            `No way data found for ID ${validation.wayId}. ` +
            `This might not be a valid way, or it might be a node or relation instead.`
        );
        return;
    }

    // Display data
    displayWayData(validation.wayId);

    // Update URL without page reload
    const url = new URL(window.location);
    url.searchParams.set('way', validation.wayId);
    window.history.pushState({}, '', url);
}

/**
 * Load way from URL parameter on page load
 */
function loadFromURL() {
    const urlParams = new URLSearchParams(window.location.search);
    const wayId = urlParams.get('way');

    if (wayId) {
        wayIdInput.value = wayId;
        handleSubmit({ preventDefault: () => { } });
    }
}

/**
 * Initialize theme based on localStorage and setup theme toggle button
 */
function initializeTheme() {
    const themeBtn = document.getElementById('themeToggleBtn');
    if (!themeBtn) return;
    const themeIcon = themeBtn.querySelector('.theme-icon');

    // Sync button icon with current attribute on documentElement (set by inline script)
    const currentTheme = document.documentElement.getAttribute('data-theme') || 'light';
    if (currentTheme === 'dark') {
        themeIcon.textContent = '🌙';
    } else {
        themeIcon.textContent = '☀️';
    }

    themeBtn.addEventListener('click', () => {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        if (isDark) {
            document.documentElement.removeAttribute('data-theme');
            themeIcon.textContent = '☀️';
            localStorage.setItem('theme', 'light');
        } else {
            document.documentElement.setAttribute('data-theme', 'dark');
            themeIcon.textContent = '🌙';
            localStorage.setItem('theme', 'dark');
        }
    });
}

// The map is shown from the start so features can be picked on it
initializeMap();

// Event listeners
searchForm.addEventListener('submit', handleSubmit);

// Event listener delegation for dynamic elements in history content
historyContent.addEventListener('click', (event) => {
    if (event.target && event.target.id === 'toggleTagsViewBtn') {
        toggleTagsView();
    }
});

// Load from URL and initialize theme on page load
window.addEventListener('DOMContentLoaded', () => {
    initializeTheme();
    loadFromURL();
});
