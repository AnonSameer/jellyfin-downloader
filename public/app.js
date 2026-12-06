/* Jellyfin Downloader — phone UI.
 * Search / Downloads talk to /api/media (Radarr + Sonarr). Direct talks to /download (unchanged).
 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function bytes(n) {
    if (!n) return '';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / 1024 ** i).toFixed(i >= 3 ? 1 : 0)} ${u[i]}`;
}

// Radarr/Sonarr time left: "hh:mm:ss" or "d.hh:mm:ss"
function eta(t) {
    if (!t) return '';
    const m = /^(?:(\d+)\.)?(\d+):(\d+):(\d+)/.exec(t);
    if (!m) return '';
    const [d, h, min] = [+(m[1] || 0), +m[2], +m[3]];
    if (d) return `${d}d ${h}h left`;
    if (h) return `${h}h ${min}m left`;
    if (min) return `${min}m left`;
    return '<1m left';
}

function runtime(min) {
    if (!min) return '';
    return min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min}m`;
}

async function api(path, options = {}) {
    const res = await fetch(path, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        body: options.body ? JSON.stringify(options.body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch (_) { /* empty body */ }
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
}

function toast(message, type = 'ok') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    $('#toasts').appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, type === 'error' ? 6000 : 3500);
    if (navigator.vibrate) navigator.vibrate(type === 'error' ? [40, 60, 40] : 30);
}

const STATE_LABEL = {
    available: '✓ In library',
    requested: 'Requested',
    downloading: 'Downloading',
    none: ''
};

function poster(item, cls = '') {
    const initial = esc((item.title || '?').charAt(0));
    return item.poster
        ? `<img class="poster ${cls}" src="${esc(item.poster)}" alt="" loading="lazy" onerror="this.outerHTML='<div class=&quot;poster placeholder ${cls}&quot;>${initial}</div>'">`
        : `<div class="poster placeholder ${cls}">${initial}</div>`;
}

function card(item, sub) {
    const label = STATE_LABEL[item.state];
    return `
        <button type="button" class="card-tile" data-kind="${item.kind}" data-id="${item.id}">
            <div class="poster-wrap">
                ${poster(item)}
                ${label ? `<span class="state-pill ${item.state}">${label}</span>` : ''}
                <span class="kind-pill">${item.kind === 'movie' ? 'Movie' : 'TV'}</span>
            </div>
            <div class="tile-title">${esc(item.title)}</div>
            <div class="tile-sub">${esc(sub ?? item.subtitle ?? item.year ?? '')}</div>
        </button>`;
}

// =========================================================================== app

class App {
    constructor() {
        this.view = 'search';
        this.type = 'all';
        this.searchSeq = 0;
        this.activity = null;
        this.detail = null;

        this.bindTabs();
        this.bindSearch();
        this.bindDirect();
        this.bindSheets();
        this.checkJellyfin();

        const saved = localStorage.getItem('view');
        this.show(['search', 'downloads', 'direct'].includes(saved) ? saved : 'search');

        this.refreshActivity();
        this.refreshDirect();
        setInterval(() => {
            if (document.hidden) return;
            this.refreshActivity();
            if (this.view === 'direct') this.refreshDirect();
        }, 5000);
        document.addEventListener('visibilitychange', () => { if (!document.hidden) this.refreshActivity(); });
    }

    // ------------------------------------------------------------------ navigation

    bindTabs() {
        $$('.tab').forEach(t => t.addEventListener('click', () => this.show(t.dataset.view)));
        document.addEventListener('click', e => {
            const go = e.target.closest('[data-goto]');
            if (go) { e.preventDefault(); this.show(go.dataset.goto); }
            const tile = e.target.closest('.card-tile');
            if (tile) this.openDetail(tile.dataset.kind, tile.dataset.id);
        });
    }

    show(view) {
        this.view = view;
        localStorage.setItem('view', view);
        $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === view));
        $$('.view').forEach(v => v.classList.toggle('active', v.id === `view-${view}`));
        $('#pageTitle').textContent = { search: 'Movies & TV', downloads: 'Downloads', direct: 'Direct download' }[view];
        window.scrollTo({ top: 0 });
        if (view === 'downloads') this.refreshActivity();
        if (view === 'direct') this.refreshDirect();
    }

    // ------------------------------------------------------------------ search

    bindSearch() {
        const input = $('#searchInput');
        let timer;
        input.addEventListener('input', () => {
            $('#clearSearch').hidden = !input.value;
            clearTimeout(timer);
            timer = setTimeout(() => this.search(), 450);
        });
        $('#searchForm').addEventListener('submit', e => {
            e.preventDefault();
            clearTimeout(timer);
            input.blur();
            this.search();
        });
        $('#clearSearch').addEventListener('click', () => {
            input.value = '';
            $('#clearSearch').hidden = true;
            this.search();
            input.focus();
        });
        $$('#typeChips .chip').forEach(c => c.addEventListener('click', () => {
            this.type = c.dataset.type;
            $$('#typeChips .chip').forEach(x => x.classList.toggle('active', x === c));
            this.search();
        }));
    }

    async search() {
        const q = $('#searchInput').value.trim();
        const out = $('#searchResults');
        const seq = ++this.searchSeq;
        $('#home').hidden = !!q;
        if (!q) { out.innerHTML = ''; return; }

        out.innerHTML = `<div class="grid">${'<div class="card-tile skeleton"><div class="poster-wrap"></div><div class="tile-title"></div></div>'.repeat(6)}</div>`;
        try {
            const data = await api(`/api/media/search?q=${encodeURIComponent(q)}&type=${this.type}`);
            if (seq !== this.searchSeq) return;   // a newer search is already running
            const warn = data.errors.length ? `<div class="notice">${esc(data.errors.join(' · '))}</div>` : '';
            out.innerHTML = data.results.length
                ? `${warn}<div class="grid">${data.results.map(r => card(r)).join('')}</div>`
                : `${warn}<div class="empty">Nothing found for “${esc(q)}”</div>`;
        } catch (err) {
            if (seq === this.searchSeq) out.innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
        }
    }

    // ------------------------------------------------------------------ details sheet

    bindSheets() {
        $$('.sheet').forEach(sheet => sheet.addEventListener('click', e => {
            if (e.target.closest('[data-close]')) this.closeSheet(sheet);
        }));
        window.addEventListener('popstate', () => {
            const open = $$('.sheet').filter(s => !s.hidden).pop();
            if (open) this.closeSheet(open, true);
        });
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                const open = $$('.sheet').filter(s => !s.hidden).pop();
                if (open) this.closeSheet(open);
            }
        });
    }

    openSheet(sheet) {
        if (sheet.hidden) {
            sheet.hidden = false;
            history.pushState({ sheet: sheet.id }, '');   // phone back button closes the sheet
            requestAnimationFrame(() => sheet.classList.add('open'));
            document.body.classList.add('no-scroll');
        }
    }

    closeSheet(sheet, fromHistory = false) {
        if (sheet.hidden) return;
        sheet.classList.remove('open');
        setTimeout(() => {
            sheet.hidden = true;
            if (!$$('.sheet').some(s => !s.hidden)) document.body.classList.remove('no-scroll');
        }, 250);
        if (!fromHistory) history.back();
    }

    async openDetail(kind, id) {
        const panel = $('#detailPanel');
        panel.innerHTML = `<div class="sheet-loading"><div class="spinner"></div></div>`;
        panel.scrollTop = 0;
        this.openSheet($('#detailSheet'));
        try {
            this.detail = await api(`/api/media/${kind}/${id}`);
            this.selectedSeasons = new Set();
            this.renderDetail();
        } catch (err) {
            panel.innerHTML = `<div class="sheet-body"><div class="notice error">${esc(err.message)}</div><button class="btn" data-close>Close</button></div>`;
        }
    }

    renderDetail() {
        const d = this.detail;
        const panel = $('#detailPanel');
        const meta = [d.year, runtime(d.runtime), d.certification, d.network || d.studio].filter(Boolean);
        const statusText = d.kind === 'series' && d.status ? { continuing: 'Still airing', ended: 'Ended', upcoming: 'Upcoming' }[d.status] : null;

        panel.innerHTML = `
            <div class="hero" style="${d.fanart ? `background-image:url('${esc(d.fanart)}')` : ''}">
                <button type="button" class="close-btn" data-close aria-label="Close">✕</button>
            </div>
            <div class="sheet-body">
                <div class="detail-head">
                    ${poster(d, 'detail-poster')}
                    <div class="detail-titles">
                        <h2>${esc(d.title)}</h2>
                        <div class="meta">${meta.map(esc).join(' · ')}</div>
                        <div class="meta">
                            ${d.rating ? `<span class="rating">★ ${d.rating}</span>` : ''}
                            ${statusText ? `<span class="muted">${statusText}</span>` : ''}
                        </div>
                        ${STATE_LABEL[d.state] ? `<span class="state-pill inline ${d.state}">${STATE_LABEL[d.state]}</span>` : ''}
                    </div>
                </div>
                ${d.genres.length ? `<div class="genres">${d.genres.map(g => `<span>${esc(g)}</span>`).join('')}</div>` : ''}
                ${d.overview ? `<p class="overview clamp" id="overview">${esc(d.overview)}</p>` : ''}
                <div id="detailActions">${d.kind === 'movie' ? this.movieActions(d) : this.seriesActions(d)}</div>
            </div>`;

        const ov = $('#overview');
        if (ov) ov.addEventListener('click', () => ov.classList.toggle('clamp'));
        d.kind === 'movie' ? this.bindMovieActions(d) : this.bindSeriesActions(d);
    }

    movieActions(d) {
        if (d.state === 'available') {
            return `<div class="info-box ok">✓ Already in your Movies library${d.size ? ` · ${bytes(d.size)}` : ''}</div>`;
        }
        if (d.state === 'downloading') {
            return `<div class="info-box">⬇ Downloading now — see <a href="#" data-goto="downloads" data-close>Downloads</a></div>`;
        }
        const requested = d.state === 'requested';
        return `
            ${requested ? `<div class="info-box">Requested — waiting for a good 1080p release to show up. Radarr keeps checking automatically.</div>` : ''}
            <button type="button" class="btn primary big" data-act="get">${requested ? 'Search again now' : 'Get movie'}</button>
            <p class="hint">Picks the best 1080p release with the most seeders, then puts it in Movies.</p>
            <button type="button" class="btn" data-act="pick">Choose the release myself</button>
            ${requested ? `<button type="button" class="btn ghost danger" data-act="cancel">Cancel request</button>` : ''}`;
    }

    bindMovieActions(d) {
        const act = (name, fn) => { const b = $(`[data-act="${name}"]`); if (b) b.addEventListener('click', () => fn(b)); };
        act('get', b => this.run(b, 'Sending to Radarr…', async () => {
            await api(`/api/media/movie/${d.id}/request`, { method: 'POST', body: { autoSearch: true } });
            toast(`${d.title}: searching for a 1080p release`);
            this.closeSheet($('#detailSheet'));
            this.refreshActivity();
        }));
        act('pick', () => this.openReleases(d));
        act('cancel', b => this.run(b, 'Cancelling…', async () => {
            await api(`/api/media/movie/${d.id}/cancel`, { method: 'POST' });
            toast(`${d.title}: request cancelled`);
            await this.reloadDetail();
            this.refreshActivity();
        }));
    }

    seriesActions(d) {
        const seasons = d.seasons;
        const chips = seasons.map(s => {
            const full = s.total && s.onDisk >= s.total;
            const status = s.onDisk ? `${s.onDisk}${s.total ? `/${s.total}` : ''} eps` : (s.monitored ? 'Requested' : '');
            return `
                <button type="button" class="season ${full ? 'full' : ''} ${s.monitored ? 'monitored' : ''}" data-season="${s.number}">
                    <span class="season-num">Season ${s.number}</span>
                    <span class="season-status">${full ? '✓ ' : ''}${esc(status)}</span>
                </button>`;
        }).join('');

        return `
            ${d.episodesOnDisk ? `<div class="info-box ok">✓ ${d.episodesOnDisk} episode${d.episodesOnDisk === 1 ? '' : 's'} in your TV library${d.size ? ` · ${bytes(d.size)}` : ''}</div>` : ''}
            ${d.state === 'downloading' ? `<div class="info-box">⬇ Downloading now — see <a href="#" data-goto="downloads" data-close>Downloads</a></div>` : ''}
            <div class="section-head small"><h3>Which seasons?</h3>${seasons.length > 1 ? `<button type="button" class="link-btn" data-act="all">Select all</button>` : ''}</div>
            <div class="seasons">${chips || '<div class="muted">No seasons listed yet</div>'}</div>
            <label class="toggle">
                <input type="checkbox" id="followNew" ${d.followingNew ? 'checked' : ''}>
                <span class="toggle-ui"></span>
                <span><b>Get new episodes automatically</b><br><span class="muted">${d.status === 'ended' ? 'This show has ended' : 'Downloads each new episode after it airs'}</span></span>
            </label>
            <button type="button" class="btn primary big" data-act="get" disabled>Select seasons</button>
            <button type="button" class="btn" data-act="pick" disabled>Choose the release myself</button>
            ${d.followingNew ? `<button type="button" class="btn ghost danger" data-act="unfollow">Stop getting new episodes</button>` : ''}
            ${d.state === 'requested' ? `<button type="button" class="btn ghost danger" data-act="cancel">Cancel missing episodes</button>` : ''}`;
    }

    bindSeriesActions(d) {
        const get = $('[data-act="get"]');
        const pick = $('[data-act="pick"]');
        const follow = $('#followNew');

        const update = () => {
            const n = this.selectedSeasons.size;
            $$('.season').forEach(el => el.classList.toggle('selected', this.selectedSeasons.has(+el.dataset.season)));
            const followChanged = follow.checked && !d.followingNew;
            get.disabled = !n && !followChanged;
            get.textContent = n
                ? `Get ${n === d.seasons.length && n > 1 ? 'all seasons' : n === 1 ? `season ${[...this.selectedSeasons][0]}` : `${n} seasons`}${follow.checked ? ' + new episodes' : ''}`
                : followChanged ? 'Only get new episodes' : 'Select seasons';
            pick.disabled = n !== 1;
            pick.textContent = n === 1 ? `Choose the release for season ${[...this.selectedSeasons][0]}` : 'Choose the release myself (pick one season)';
        };

        $$('.season').forEach(el => el.addEventListener('click', () => {
            const n = +el.dataset.season;
            this.selectedSeasons.has(n) ? this.selectedSeasons.delete(n) : this.selectedSeasons.add(n);
            update();
        }));
        const all = $('[data-act="all"]');
        if (all) all.addEventListener('click', () => {
            const every = this.selectedSeasons.size === d.seasons.length;
            this.selectedSeasons = new Set(every ? [] : d.seasons.map(s => s.number));
            all.textContent = every ? 'Select all' : 'Select none';
            update();
        });
        follow.addEventListener('change', update);
        update();

        get.addEventListener('click', () => this.run(get, 'Sending to Sonarr…', async () => {
            const seasons = [...this.selectedSeasons];
            await api(`/api/media/series/${d.id}/request`, { method: 'POST', body: { seasons, followNew: follow.checked } });
            toast(seasons.length
                ? `${d.title}: searching for ${seasons.length === 1 ? `season ${seasons[0]}` : `${seasons.length} seasons`}`
                : `${d.title}: new episodes will download automatically`);
            this.closeSheet($('#detailSheet'));
            this.refreshActivity();
        }));
        pick.addEventListener('click', () => this.openReleases(d, [...this.selectedSeasons][0]));

        const unfollow = $('[data-act="unfollow"]');
        if (unfollow) unfollow.addEventListener('click', () => this.run(unfollow, 'Saving…', async () => {
            await api(`/api/media/series/${d.id}/unfollow`, { method: 'POST' });
            toast(`${d.title}: new episodes won't download anymore`);
            await this.reloadDetail();
        }));
        const cancel = $('[data-act="cancel"]');
        if (cancel) cancel.addEventListener('click', () => this.run(cancel, 'Cancelling…', async () => {
            await api(`/api/media/series/${d.id}/cancel`, { method: 'POST' });
            toast(`${d.title}: missing episodes cancelled`);
            await this.reloadDetail();
            this.refreshActivity();
        }));
    }

    async reloadDetail() {
        if (!this.detail) return;
        this.detail = await api(`/api/media/${this.detail.kind}/${this.detail.id}`);
        this.selectedSeasons = new Set();
        this.renderDetail();
    }

    // Run an async action with a busy button; errors become a toast.
    async run(button, busyText, fn) {
        const text = button.textContent;
        button.disabled = true;
        button.innerHTML = `<span class="spinner small"></span> ${esc(busyText)}`;
        try {
            await fn();
        } catch (err) {
            toast(err.message, 'error');
        } finally {
            if (button.isConnected) { button.disabled = false; button.textContent = text; }
        }
    }

    // ------------------------------------------------------------------ pick a release

    async openReleases(d, season) {
        const panel = $('#releasePanel');
        const heading = `${esc(d.title)}${d.kind === 'series' ? ` · Season ${season}` : ''}`;
        panel.innerHTML = `
            <div class="sheet-body">
                <div class="release-head">
                    <div><h2>Choose a release</h2><div class="muted">${heading}</div></div>
                    <button type="button" class="close-btn static" data-close aria-label="Close">✕</button>
                </div>
                <div class="sheet-loading tall"><div class="spinner"></div><p>Searching torrent sites…<br><span class="muted">This can take up to a minute.</span></p></div>
            </div>`;
        panel.scrollTop = 0;
        this.openSheet($('#releaseSheet'));

        let list;
        try {
            const q = d.kind === 'series' ? `?season=${season}` : '';
            list = await api(`/api/media/${d.kind}/${d.id}/releases${q}`);
        } catch (err) {
            $('.sheet-loading', panel).outerHTML = `<div class="notice error">${esc(err.message)}</div>`;
            return;
        }

        const good = list.filter(r => r.approved);
        const other = list.filter(r => !r.approved);
        const row = (r, i) => `
            <div class="release ${r.approved ? '' : 'rejected'}">
                <div class="release-title">${esc(r.title)}</div>
                <div class="release-tags">
                    <span class="tag q${r.resolution >= 2160 ? '4k' : r.resolution >= 1080 ? '1080' : ''}">${esc(r.quality)}</span>
                    ${r.size ? `<span class="tag">${bytes(r.size)}</span>` : ''}
                    <span class="tag seeds ${r.seeders >= 10 ? 'good' : r.seeders > 0 ? 'low' : 'dead'}">▲ ${r.seeders} seeders</span>
                    ${d.kind === 'series' ? `<span class="tag">${r.fullSeason ? 'Full season' : 'Single episode'}</span>` : ''}
                    <span class="tag muted">${esc(r.indexer)} · ${r.ageDays}d</span>
                </div>
                ${r.rejections.length ? `<div class="release-why">${r.rejections.map(esc).join(' · ')}</div>` : ''}
                <button type="button" class="btn small ${r.approved ? 'primary' : ''}" data-release="${i}">Download this</button>
            </div>`;

        const all = [...good, ...other];
        $('.sheet-loading', panel).outerHTML = all.length ? `
            <p class="hint">${good.length ? `${good.length} match${good.length === 1 ? 'es' : ''} your 1080p settings (most seeders first).` : 'Nothing matches your 1080p settings.'} More seeders = faster download.</p>
            ${good.map((r, i) => row(r, i)).join('')}
            ${other.length ? `
                <details class="others"${good.length ? '' : ' open'}>
                    <summary>${other.length} other release${other.length === 1 ? '' : 's'} (don't match the settings)</summary>
                    ${other.map((r, i) => row(r, good.length + i)).join('')}
                </details>` : ''}`
            : `<div class="empty">No releases found on any site right now.</div>`;

        $$('[data-release]', panel).forEach(b => b.addEventListener('click', () => {
            const r = all[+b.dataset.release];
            this.run(b, 'Sending…', async () => {
                await api(`/api/media/${d.kind}/grab`, { method: 'POST', body: { guid: r.guid, indexerId: r.indexerId, id: d.id, season: d.kind === 'series' ? season : null } });
                toast('Download started');
                this.closeSheet($('#releaseSheet'));
                setTimeout(() => {
                    this.closeSheet($('#detailSheet'));
                    this.show('downloads');
                }, 300);
            });
        }));
    }

    // ------------------------------------------------------------------ activity

    async refreshActivity() {
        try {
            this.activity = await api('/api/media/activity');
        } catch (err) {
            if (this.view === 'downloads') $('#activityDownloads').innerHTML = `<div class="notice error">${esc(err.message)}</div>`;
            return;
        }
        const { downloads, wanted, recent } = this.activity;

        const badge = $('#downloadsBadge');
        badge.hidden = !downloads.length;
        badge.textContent = downloads.length;

        // Home rails on the search page
        const rail = (id, items, sub) => {
            $(`#${id}`).hidden = !items.length;
            $(`#${id}Rail`).innerHTML = items.map(i => card(i, sub && sub(i))).join('');
        };
        rail('homeDownloading', downloads.filter(x => x.id), x => `${Math.round(x.progress * 100)}% · ${x.subtitle || ''}`);
        rail('homeRecent', recent, x => x.subtitle || x.year);
        rail('homeWanted', wanted);
        $('#homeHint').hidden = !!(downloads.length || recent.length || wanted.length);

        this.renderDownloads(downloads);
        $('#activityWanted').innerHTML = wanted.length ? `
            <div class="section-head"><h2>Waiting for a release</h2></div>
            <p class="hint">Radarr/Sonarr check the sites regularly and grab these when a good release appears.</p>
            <div class="grid">${wanted.map(w => card(w)).join('')}</div>` : '';
        $('#activityRecent').innerHTML = recent.length ? `
            <div class="section-head"><h2>Recently added to Jellyfin</h2></div>
            <div class="grid">${recent.map(r => card(r, r.subtitle || r.year)).join('')}</div>` : '';
    }

    renderDownloads(downloads) {
        const el = $('#activityDownloads');
        const open = new Set($$('.dl.expanded', el).map(x => x.dataset.key));
        const STATE = {
            downloading: '', importing: 'Moving into library…', queued: 'Queued', paused: 'Paused',
            delay: 'Waiting', stalled: 'Waiting for seeders', problem: 'Problem'
        };
        el.innerHTML = `
            <div class="section-head"><h2>Downloading</h2></div>
            ${downloads.length ? downloads.map(x => {
                const key = `${x.kind}:${x.queueIds.join(',')}`;
                const pct = Math.round(x.progress * 100);
                const info = [STATE[x.state] || `${pct}%`, x.size ? bytes(x.size) : '', eta(x.timeleft)].filter(Boolean).join(' · ');
                return `
                <div class="dl ${x.state} ${open.has(key) ? 'expanded' : ''}" data-key="${esc(key)}">
                    <div class="dl-main">
                        ${poster(x, 'thumb')}
                        <div class="dl-text">
                            <div class="dl-title">${esc(x.title)}${x.year ? ` <span class="muted">(${x.year})</span>` : ''}</div>
                            <div class="dl-sub">${esc(x.subtitle || '')}</div>
                            <div class="bar"><div style="width:${pct}%"></div></div>
                            <div class="dl-info">${esc(info)}</div>
                        </div>
                    </div>
                    ${x.message ? `<div class="dl-msg">${esc(x.message)}</div>` : ''}
                    <div class="dl-more">
                        <div class="muted small">${esc(x.release)}${x.quality ? ` · ${esc(x.quality)}` : ''}</div>
                        <div class="dl-actions">
                            <button type="button" class="btn small" data-dl="retry">Try a different release</button>
                            <button type="button" class="btn small ghost danger" data-dl="cancel">Cancel</button>
                        </div>
                    </div>
                </div>`;
            }).join('') : `<div class="empty small">Nothing downloading right now.</div>`}`;

        $$('.dl', el).forEach((row, i) => {
            const x = downloads[i];
            $('.dl-main', row).addEventListener('click', () => row.classList.toggle('expanded'));
            $$('[data-dl]', row).forEach(b => b.addEventListener('click', () => {
                const retry = b.dataset.dl === 'retry';
                const q = retry
                    ? `Remove this download and look for a different release of "${x.title}"?`
                    : `Cancel "${x.title}"? It will be removed from qBittorrent and won't be downloaded again.`;
                if (!confirm(q)) return;
                this.run(b, retry ? 'Looking…' : 'Cancelling…', async () => {
                    await api(`/api/media/${x.kind}/queue/remove`, { method: 'POST', body: { queueIds: x.queueIds, retry } });
                    toast(retry ? 'Looking for a different release' : 'Download cancelled');
                    this.refreshActivity();
                });
            }));
        });
    }

    // ------------------------------------------------------------------ Jellyfin

    async checkJellyfin() {
        try {
            const s = await api('/jellyfin/status');
            const btn = $('#refreshBtn');
            btn.hidden = !s.enabled;
            btn.addEventListener('click', () => {
                btn.classList.add('spinning');
                api('/jellyfin/refresh', { method: 'POST' })
                    .then(() => toast('Jellyfin library scan started'))
                    .catch(err => toast(err.message, 'error'))
                    .finally(() => btn.classList.remove('spinning'));
            });
        } catch (_) { /* Jellyfin not configured */ }
    }

    // ------------------------------------------------------------------ direct downloads

    bindDirect() {
        $('#downloadForm').addEventListener('submit', async e => {
            e.preventDefault();
            const url = $('#url').value.trim();
            const filename = $('#filename').value.trim();
            try {
                const u = new URL(url);
                if (!/^https?:$/.test(u.protocol)) throw new Error();
            } catch (_) {
                toast('Please enter a valid http(s) link', 'error');
                return;
            }
            const btn = $('#downloadBtn');
            this.run(btn, 'Starting…', async () => {
                const r = await api('/download', { method: 'POST', body: { url, filename: filename || null } });
                toast(r.message || 'Download started');
                $('#url').value = '';
                $('#filename').value = '';
                this.refreshDirect();
            });
        });
    }

    async refreshDirect() {
        let list = [];
        try { list = await api('/downloads'); } catch (_) { return; }
        $('#directDownloads').innerHTML = list.length ? `
            <div class="section-head"><h2>Active downloads</h2></div>
            ${list.map(d => {
                const done = /completed/i.test(d.status) || d.progress === 100;
                const failed = /failed/i.test(d.status);
                return `
                <div class="dl direct ${failed ? 'problem' : ''}">
                    <div class="dl-text">
                        <div class="dl-title">${done ? '✓ ' : ''}${esc(d.filename)}</div>
                        ${typeof d.progress === 'number' ? `<div class="bar"><div style="width:${Math.min(100, d.progress)}%"></div></div>` : ''}
                        <div class="dl-info">${!done && !failed ? '<span class="spinner tiny"></span> ' : ''}${esc(d.status)}</div>
                    </div>
                </div>`;
            }).join('')}` : '';
    }
}

new App();
