const FileUtils = require('../utils/fileUtils');

/*
 * Talks to Radarr (movies) and Sonarr (TV) so the phone UI can search, request and follow downloads.
 *
 * Radarr/Sonarr do the real work: they search the sites in Prowlarr, send the best 1080p torrent
 * to qBittorrent, then rename and move the finished file into /media/movies or /media/tv-shows and
 * tell Jellyfin to scan. This service never touches Jellyfin or any folder on disk itself.
 */

const LIBRARY_GUARD = '/mnt/direct-downloads';

class ArrClient {
  constructor(name, url, apiKey) {
    this.name = name;
    this.base = url ? `${url.replace(/\/+$/, '')}/api/v3` : null;
    this.apiKey = apiKey;
  }

  get enabled() {
    return !!(this.base && this.apiKey);
  }

  async call(method, path, body, timeoutMs = 30000) {
    const res = await fetch(this.base + path, {
      method,
      headers: { 'X-Api-Key': this.apiKey, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try {
        const parsed = JSON.parse(text);
        message = Array.isArray(parsed)
          ? parsed.map(e => e.errorMessage || e.message).join('; ')
          : parsed.message || parsed.errorMessage || text;
      } catch (_) { /* not JSON */ }
      throw new Error(`${this.name}: ${message || res.statusText} (HTTP ${res.status})`);
    }
    return text ? JSON.parse(text) : null;
  }

  get(path, timeoutMs) { return this.call('GET', path, undefined, timeoutMs); }
  post(path, body, timeoutMs) { return this.call('POST', path, body, timeoutMs); }
  put(path, body) { return this.call('PUT', path, body); }
  del(path, body) { return this.call('DELETE', path, body); }
}

// ---------------------------------------------------------------- image helpers

function image(images, type) {
  const img = (images || []).find(i => i.coverType === type);
  if (!img || !img.remoteUrl) return null;
  // TMDB serves any size; ask for a phone-sized one instead of the original.
  return img.remoteUrl.replace('/t/p/original/', type === 'poster' ? '/t/p/w500/' : '/t/p/w1280/');
}

function movieRating(ratings) {
  if (!ratings) return null;
  const r = (ratings.imdb && ratings.imdb.value) || (ratings.tmdb && ratings.tmdb.value);
  return r ? Math.round(r * 10) / 10 : null;
}

function seriesRating(ratings) {
  return ratings && ratings.value ? Math.round(ratings.value * 10) / 10 : null;
}

// ---------------------------------------------------------------- service

class MediaService {
  constructor(config) {
    const c = config.media || {};
    this.radarr = new ArrClient('Radarr', c.radarrUrl, c.radarrApiKey);
    this.sonarr = new ArrClient('Sonarr', c.sonarrUrl, c.sonarrApiKey);
    this.qualityProfileName = c.qualityProfile || 'HD-1080p';
    this.defaults = {};   // cached quality profile id + root folder per app

    console.log(`🎬 Radarr: ${this.radarr.enabled ? '✅ ' + c.radarrUrl : '❌ not configured'}`);
    console.log(`📺 Sonarr: ${this.sonarr.enabled ? '✅ ' + c.sonarrUrl : '❌ not configured'}`);
  }

  isEnabled() {
    return this.radarr.enabled || this.sonarr.enabled;
  }

  status() {
    return { movies: this.radarr.enabled, tv: this.sonarr.enabled };
  }

  client(kind) {
    const c = kind === 'movie' ? this.radarr : this.sonarr;
    if (!c.enabled) throw new Error(`${c.name} is not configured in secrets.json`);
    return c;
  }

  // Quality profile + library folder used for new requests (looked up once, then cached).
  async getDefaults(kind) {
    if (this.defaults[kind]) return this.defaults[kind];
    const api = this.client(kind);
    const [profiles, roots] = await Promise.all([api.get('/qualityprofile'), api.get('/rootfolder')]);
    const profile = profiles.find(p => p.name === this.qualityProfileName) || profiles[0];
    const root = roots[0];
    if (!profile || !root) throw new Error(`${api.name} has no quality profile or root folder set up`);
    if (root.path.startsWith(LIBRARY_GUARD)) throw new Error(`${api.name} root folder is not allowed`);
    this.defaults[kind] = { qualityProfileId: profile.id, rootFolderPath: root.path };
    return this.defaults[kind];
  }

  // -------------------------------------------------------------- normalising

  movieCard(m, queue = new Set()) {
    const inLibrary = !!m.id;
    let state = 'none';
    if (m.hasFile) state = 'available';
    else if (inLibrary && queue.has(m.id)) state = 'downloading';
    else if (inLibrary && m.monitored) state = 'requested';
    return {
      kind: 'movie',
      id: m.tmdbId,
      libraryId: m.id || null,
      title: m.title,
      year: m.year || null,
      overview: m.overview || '',
      poster: image(m.images, 'poster'),
      fanart: image(m.images, 'fanart'),
      rating: movieRating(m.ratings),
      runtime: m.runtime || null,
      genres: (m.genres || []).slice(0, 3),
      certification: m.certification || null,
      status: m.status,
      studio: m.studio || null,
      trailer: m.youTubeTrailerId || null,
      size: m.sizeOnDisk || 0,
      state
    };
  }

  seriesCard(s, queue = new Set()) {
    const inLibrary = !!s.id;
    const st = s.statistics || {};
    let state = 'none';
    if (inLibrary && queue.has(s.id)) state = 'downloading';
    else if (inLibrary && st.episodeCount > st.episodeFileCount) state = 'requested';
    else if (st.episodeFileCount > 0) state = 'available';
    else if (inLibrary && s.monitored && s.monitorNewItems === 'all') state = 'requested';
    return {
      kind: 'series',
      id: s.tvdbId,
      libraryId: s.id || null,
      title: s.title,
      year: s.year || null,
      overview: s.overview || '',
      poster: image(s.images, 'poster'),
      fanart: image(s.images, 'fanart'),
      rating: seriesRating(s.ratings),
      runtime: s.runtime || null,
      genres: (s.genres || []).slice(0, 3),
      certification: s.certification || null,
      status: s.status,
      network: s.network || null,
      seasonCount: (s.seasons || []).filter(x => x.seasonNumber > 0).length,
      episodesOnDisk: st.episodeFileCount || 0,
      followingNew: !!(inLibrary && s.monitored && s.monitorNewItems === 'all'),
      seasons: (s.seasons || [])
        .filter(x => x.seasonNumber > 0)
        .map(x => ({
          number: x.seasonNumber,
          monitored: inLibrary ? !!x.monitored : false,
          onDisk: (x.statistics && x.statistics.episodeFileCount) || 0,
          total: (x.statistics && x.statistics.totalEpisodeCount) || null
        })),
      size: st.sizeOnDisk || 0,
      state
    };
  }

  async queuedIds(kind) {
    try {
      const api = this.client(kind);
      const q = await api.get('/queue?pageSize=200');
      return new Set(q.records.map(r => (kind === 'movie' ? r.movieId : r.seriesId)).filter(Boolean));
    } catch (_) {
      return new Set();
    }
  }

  // -------------------------------------------------------------- search & details

  async search(term, type = 'all') {
    const jobs = [];
    if ((type === 'all' || type === 'movie') && this.radarr.enabled) {
      jobs.push(Promise.all([
        this.radarr.get('/movie/lookup?term=' + encodeURIComponent(term)),
        this.radarr.get('/movie'),
        this.queuedIds('movie')
      ]).then(([list, lib, q]) => {
        // Search results lack file info for movies you have; use the library entry instead.
        const have = new Map(lib.map(m => [m.tmdbId, m]));
        return list.slice(0, 20).map(m => this.movieCard(have.get(m.tmdbId) || m, q));
      }));
    }
    if ((type === 'all' || type === 'series') && this.sonarr.enabled) {
      jobs.push(Promise.all([
        this.sonarr.get('/series/lookup?term=' + encodeURIComponent(term)),
        this.sonarr.get('/series'),
        this.queuedIds('series')
      ]).then(([list, lib, q]) => {
        const have = new Map(lib.map(s => [s.tvdbId, s]));
        return list.slice(0, 20).map(s => this.seriesCard(have.get(s.tvdbId) || s, q));
      }));
    }
    const settled = await Promise.allSettled(jobs);
    const errors = settled.filter(r => r.status === 'rejected').map(r => r.reason.message);
    const lists = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
    // Interleave movies and shows so the best match of each shows near the top.
    const results = [];
    for (let i = 0; lists.some(l => i < l.length); i++) {
      lists.forEach(l => { if (i < l.length) results.push(l[i]); });
    }
    // Titles that match what was typed come first; otherwise keep each app's own ranking.
    const norm = t => (t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const q = norm(term);
    const score = r => {
      const t = norm(r.title);
      return t === q ? 0 : t.startsWith(q) ? 1 : t.includes(q) ? 2 : 3;
    };
    results.forEach((r, i) => { r._rank = i; });
    results.sort((a, b) => score(a) - score(b) || a._rank - b._rank);
    results.forEach(r => { delete r._rank; });
    return { results, errors };
  }

  async findMovie(tmdbId) {
    const [inLib] = await this.radarr.get(`/movie?tmdbId=${tmdbId}`);
    return inLib || await this.radarr.get(`/movie/lookup/tmdb?tmdbId=${tmdbId}`);
  }

  async findSeries(tvdbId) {
    const [inLib] = await this.sonarr.get(`/series?tvdbId=${tvdbId}`);
    if (inLib) return inLib;
    const [found] = await this.sonarr.get(`/series/lookup?term=tvdb:${tvdbId}`);
    if (!found) throw new Error('Show not found');
    return found;
  }

  async details(kind, id) {
    this.client(kind);
    if (kind === 'movie') {
      const [m, q] = await Promise.all([this.findMovie(id), this.queuedIds('movie')]);
      return this.movieCard(m, q);
    }
    const [s, q] = await Promise.all([this.findSeries(id), this.queuedIds('series')]);
    return this.seriesCard(s, q);
  }

  // -------------------------------------------------------------- requests

  /**
   * Movie: add to Radarr (or re-enable it) and, if autoSearch, let Radarr grab the best 1080p release.
   * With autoSearch false the movie is only added, so a release can be picked by hand.
   */
  async requestMovie(tmdbId, { autoSearch = true } = {}) {
    const api = this.client('movie');
    let movie = await this.findMovie(tmdbId);

    if (!movie.id) {
      const d = await this.getDefaults('movie');
      movie = await api.post('/movie', {
        ...movie,
        qualityProfileId: d.qualityProfileId,
        rootFolderPath: d.rootFolderPath,
        monitored: true,
        minimumAvailability: 'released',
        addOptions: { searchForMovie: autoSearch, monitor: 'movieOnly' }
      });
      console.log(`🎬 [${FileUtils.getCurrentTimestamp()}] Requested movie: ${movie.title} (${movie.year})${autoSearch ? ' + search' : ''}`);
    } else {
      if (!movie.monitored) {
        movie = await api.put(`/movie/${movie.id}`, { ...movie, monitored: true });
      }
      if (autoSearch) {
        await api.post('/command', { name: 'MoviesSearch', movieIds: [movie.id] });
      }
      console.log(`🎬 [${FileUtils.getCurrentTimestamp()}] Re-requested movie: ${movie.title}${autoSearch ? ' + search' : ''}`);
    }
    return this.movieCard(movie);
  }

  /**
   * Show: add to Sonarr (or update it) monitoring the chosen seasons, then search for them.
   *   seasons      season numbers to get
   *   followNew    also get new episodes/seasons as they air
   *   autoSearch   search now (false = just mark them wanted, e.g. before picking a release by hand)
   * With no seasons and followNew true it only follows new episodes (nothing old is downloaded).
   */
  async requestSeries(tvdbId, { seasons = [], followNew = false, autoSearch = true } = {}) {
    const api = this.client('series');
    const wanted = new Set(seasons.map(Number));
    let series = await this.findSeries(tvdbId);
    const onlyFuture = wanted.size === 0 && followNew;
    if (wanted.size === 0 && !followNew) throw new Error('Pick at least one season');

    if (!series.id) {
      const d = await this.getDefaults('series');
      const body = {
        ...series,
        qualityProfileId: d.qualityProfileId,
        rootFolderPath: d.rootFolderPath,
        monitored: true,
        seasonFolder: true,
        monitorNewItems: followNew ? 'all' : 'none',
        seasons: series.seasons.map(s => ({ seasonNumber: s.seasonNumber, monitored: wanted.has(s.seasonNumber) })),
        addOptions: onlyFuture
          ? { monitor: 'future', searchForMissingEpisodes: false }
          // No "monitor" option: Sonarr then monitors exactly the seasons flagged above.
          : { searchForMissingEpisodes: autoSearch, searchForCutoffUnmetEpisodes: false }
      };
      series = await api.post('/series', body);
      console.log(`📺 [${FileUtils.getCurrentTimestamp()}] Requested show: ${series.title} seasons [${[...wanted].join(', ')}]${followNew ? ' + new episodes' : ''}`);
      return this.seriesCard(series);
    }

    // Already in Sonarr: switch the chosen seasons on (never switches anything off).
    if (onlyFuture) {
      await api.post('/seasonpass', { series: [{ id: series.id, monitored: true }], monitoringOptions: { monitor: 'future' } });
    } else {
      series.monitored = true;
      if (followNew) series.monitorNewItems = 'all';
      series.seasons.forEach(s => { if (wanted.has(s.seasonNumber)) s.monitored = true; });
      // Changing a season's monitored flag also flips its episodes (Sonarr does this on PUT).
      series = await api.put(`/series/${series.id}`, series);
      if (autoSearch) {
        for (const seasonNumber of wanted) {
          await api.post('/command', { name: 'SeasonSearch', seriesId: series.id, seasonNumber });
        }
      }
    }
    console.log(`📺 [${FileUtils.getCurrentTimestamp()}] Updated show: ${series.title} seasons [${[...wanted].join(', ')}]${followNew ? ' + new episodes' : ''}`);
    return this.details('series', tvdbId);
  }

  /** Stop following new episodes of a show (nothing on disk is removed). */
  async unfollowSeries(tvdbId) {
    const api = this.client('series');
    const series = await this.findSeries(tvdbId);
    if (!series.id) return this.seriesCard(series);
    series.monitorNewItems = 'none';
    series.monitored = false;
    await api.put(`/series/${series.id}`, series);
    return this.details('series', tvdbId);
  }

  // -------------------------------------------------------------- picking a release by hand

  /**
   * Releases for a movie / one season of a show, to pick by hand. Something not in Radarr/Sonarr yet is
   * added *unmonitored*: just looking at the list never makes anything download on its own.
   */
  async releases(kind, id, seasonNumber) {
    const api = this.client(kind);
    let path;
    let matches;
    if (kind === 'movie') {
      let movie = await this.findMovie(id);
      if (!movie.id) {
        const d = await this.getDefaults('movie');
        movie = await api.post('/movie', {
          ...movie, qualityProfileId: d.qualityProfileId, rootFolderPath: d.rootFolderPath,
          monitored: false, minimumAvailability: 'released',
          addOptions: { searchForMovie: false, monitor: 'none' }
        });
      }
      path = `/release?movieId=${movie.id}`;
      matches = r => !r.mappedMovieId || r.mappedMovieId === movie.id;
    } else {
      if (!Number.isInteger(seasonNumber)) throw Object.assign(new Error('season is required'), { status: 400 });
      let series = await this.findSeries(id);
      if (!series.id) {
        const d = await this.getDefaults('series');
        series = await api.post('/series', {
          ...series, qualityProfileId: d.qualityProfileId, rootFolderPath: d.rootFolderPath,
          monitored: false, seasonFolder: true, monitorNewItems: 'none',
          seasons: series.seasons.map(s => ({ seasonNumber: s.seasonNumber, monitored: false })),
          addOptions: { monitor: 'none', searchForMissingEpisodes: false }
        });
        // Sonarr fetches the episode list in the background; season search needs it.
        for (let i = 0; i < 20; i++) {
          const eps = await api.get(`/episode?seriesId=${series.id}`);
          if (eps.length) break;
          await new Promise(r => setTimeout(r, 1000));
        }
      }
      path = `/release?seriesId=${series.id}&seasonNumber=${seasonNumber}`;
      // Sites also return other shows with similar names; keep this show + season only.
      matches = r => r.mappedSeriesId === series.id && r.mappedSeasonNumber === seasonNumber;
    }
    const list = await api.get(path, 120000);
    return list
      .filter(r => r.protocol === 'torrent' && matches(r))
      .map(r => ({
        guid: r.guid,
        indexerId: r.indexerId,
        title: r.title,
        indexer: (r.indexer || '').replace(/\s*\(Prowlarr\)$/, ''),
        quality: r.quality && r.quality.quality ? r.quality.quality.name : '?',
        resolution: r.quality && r.quality.quality ? r.quality.quality.resolution : 0,
        size: r.size || 0,
        seeders: r.seeders || 0,
        leechers: r.leechers || 0,
        ageDays: r.age || 0,
        fullSeason: !!r.fullSeason,
        approved: !!r.approved,
        rejections: (r.rejections || []).slice(0, 3)
      }))
      .sort((a, b) => (b.approved - a.approved) || (b.seeders - a.seeders))
      .slice(0, 80);
  }

  /** Download a release picked by hand, and mark the movie / season as wanted. */
  async grab(kind, { guid, indexerId, id, season }) {
    const api = this.client(kind);
    const r = await api.post('/release', { guid, indexerId: Number(indexerId) }, 60000);
    console.log(`🧲 [${FileUtils.getCurrentTimestamp()}] Picked release: ${r && r.title ? r.title : guid}`);
    try {
      if (kind === 'movie') {
        const m = await this.findMovie(Number(id));
        if (m.id && !m.monitored) await api.put(`/movie/${m.id}`, { ...m, monitored: true });
      } else if (Number.isInteger(season)) {
        await this.requestSeries(Number(id), { seasons: [season], autoSearch: false });
      }
    } catch (err) {
      console.warn(`⚠️  Grabbed, but could not mark as wanted: ${err.message}`);
    }
    return { ok: true };
  }

  // -------------------------------------------------------------- activity

  async activity() {
    const [movieQ, tvQ, recent, wanted] = await Promise.all([
      this.radarr.enabled ? this.radarr.get('/queue?pageSize=100&includeMovie=true').catch(() => null) : null,
      this.sonarr.enabled ? this.sonarr.get('/queue?pageSize=200&includeSeries=true&includeEpisode=true').catch(() => null) : null,
      this.recentlyAdded().catch(() => []),
      this.wanted().catch(() => [])
    ]);

    const downloads = [];
    for (const r of (movieQ && movieQ.records) || []) {
      downloads.push(this.queueItem('movie', [r], r.movie && this.movieCard(r.movie), r.title));
    }
    // A season pack is one torrent but one queue record per episode: group them by torrent.
    const byDownload = new Map();
    for (const r of (tvQ && tvQ.records) || []) {
      const key = r.downloadId || `q${r.id}`;
      if (!byDownload.has(key)) byDownload.set(key, []);
      byDownload.get(key).push(r);
    }
    for (const records of byDownload.values()) {
      const r = records[0];
      const eps = records.map(x => x.episode).filter(Boolean)
        .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
      let label = r.title;
      if (eps.length === 1) {
        label = `S${String(eps[0].seasonNumber).padStart(2, '0')}E${String(eps[0].episodeNumber).padStart(2, '0')} · ${eps[0].title}`;
      } else if (eps.length > 1) {
        const seasons = [...new Set(eps.map(e => e.seasonNumber))];
        label = seasons.length === 1 ? `Season ${seasons[0]} · ${eps.length} episodes` : `${eps.length} episodes`;
      }
      downloads.push(this.queueItem('series', records, r.series && this.seriesCard(r.series), label));
    }

    const downloadingIds = new Set(downloads.map(d => `${d.kind}:${d.libraryId}`));
    return {
      downloads,
      wanted: wanted.filter(w => !downloadingIds.has(`${w.kind}:${w.libraryId}`)),
      recent
    };
  }

  queueItem(kind, records, card, subtitle) {
    const r = records[0];
    const size = r.size || 0;
    const left = r.sizeleft || 0;
    const messages = records.flatMap(x => (x.statusMessages || []).flatMap(m => m.messages || []));
    let state = 'downloading';
    if (r.trackedDownloadState === 'importPending' || r.trackedDownloadState === 'importing') state = 'importing';
    else if (r.trackedDownloadStatus === 'warning' || r.trackedDownloadStatus === 'error' || r.status === 'warning') state = 'problem';
    else if (r.status === 'queued' || r.status === 'paused' || r.status === 'delay') state = r.status;
    else if (size > 0 && left === size && !r.timeleft) state = 'stalled';
    return {
      kind,
      queueIds: records.map(x => x.id),
      libraryId: kind === 'movie' ? r.movieId : r.seriesId,
      id: card ? card.id : null,
      title: card ? card.title : r.title,
      year: card ? card.year : null,
      poster: card ? card.poster : null,
      subtitle,
      release: r.title,
      quality: r.quality && r.quality.quality ? r.quality.quality.name : null,
      progress: size > 0 ? Math.max(0, Math.min(1, 1 - left / size)) : 0,
      size,
      timeleft: r.timeleft || null,
      state,
      message: [...new Set(messages)].slice(0, 2).join(' ') || r.errorMessage || null
    };
  }

  async recentlyAdded() {
    const items = [];
    if (this.radarr.enabled) {
      const [h, lib] = await Promise.all([
        this.radarr.get('/history?page=1&pageSize=20&sortKey=date&sortDirection=descending&eventType=3'),
        this.radarr.get('/movie')
      ]);
      const byId = new Map(lib.map(m => [m.id, m]));   // history has no file info; the library does
      for (const r of h.records) {
        const m = byId.get(r.movieId);
        if (m) items.push({ ...this.movieCard(m), date: r.date, subtitle: null });
      }
    }
    if (this.sonarr.enabled) {
      const [h, lib] = await Promise.all([
        this.sonarr.get('/history?page=1&pageSize=40&sortKey=date&sortDirection=descending&eventType=3&includeEpisode=true'),
        this.sonarr.get('/series')
      ]);
      const byId = new Map(lib.map(x => [x.id, x]));
      for (const r of h.records) {
        const series = byId.get(r.seriesId);
        if (!series) continue;
        const ep = r.episode;
        items.push({
          ...this.seriesCard(series),
          date: r.date,
          subtitle: ep ? `S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}` : null
        });
      }
    }
    // One card per title (the newest import), newest first.
    const seen = new Set();
    return items
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .filter(i => { const k = `${i.kind}:${i.id}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, 12);
  }

  async wanted() {
    const items = [];
    if (this.radarr.enabled) {
      const movies = await this.radarr.get('/movie');
      movies.filter(m => m.monitored && !m.hasFile)
        .forEach(m => items.push({ ...this.movieCard(m), subtitle: m.isAvailable ? 'Waiting for a release' : 'Not released yet' }));
    }
    if (this.sonarr.enabled) {
      const missing = await this.sonarr.get('/wanted/missing?page=1&pageSize=200&includeSeries=true&monitored=true');
      const bySeries = new Map();
      for (const ep of missing.records) {
        if (!ep.series) continue;
        if (!bySeries.has(ep.seriesId)) bySeries.set(ep.seriesId, { series: ep.series, count: 0 });
        bySeries.get(ep.seriesId).count++;
      }
      for (const { series, count } of bySeries.values()) {
        items.push({ ...this.seriesCard(series), subtitle: `${count} episode${count === 1 ? '' : 's'} missing` });
      }
    }
    return items;
  }

  /**
   * Remove a download.
   *   retry true:  block this release and let Radarr/Sonarr look for a different one.
   *   retry false: cancel — remove it and stop wanting it (nothing in the library is deleted).
   */
  async removeDownload(kind, queueIds, { retry = false } = {}) {
    const api = this.client(kind);
    const ids = queueIds.map(Number).filter(Boolean);
    if (!ids.length) throw new Error('Nothing to remove');

    // Remember what the download was for before it leaves the queue.
    const q = await api.get(kind === 'movie' ? '/queue?pageSize=200' : '/queue?pageSize=200&includeEpisode=true');
    const records = q.records.filter(r => ids.includes(r.id));

    await api.del(`/queue/bulk?removeFromClient=true&blocklist=${retry}&skipRedownload=${!retry}`, { ids });

    if (!retry) {
      if (kind === 'movie') {
        for (const movieId of new Set(records.map(r => r.movieId).filter(Boolean))) {
          const m = await api.get(`/movie/${movieId}`);
          if (!m.hasFile) await api.put(`/movie/${movieId}`, { ...m, monitored: false });
        }
      } else {
        const episodeIds = records.map(r => r.episodeId).filter(Boolean);
        if (episodeIds.length) await api.put('/episode/monitor', { episodeIds, monitored: false });
      }
    }
    console.log(`🗑️  [${FileUtils.getCurrentTimestamp()}] ${retry ? 'Retrying' : 'Cancelled'} ${kind} download (${ids.length} item${ids.length === 1 ? '' : 's'})`);
    return { ok: true };
  }

  /** Stop wanting a movie / the missing episodes of a show (nothing on disk is touched). */
  async cancelWanted(kind, id) {
    const api = this.client(kind);
    if (kind === 'movie') {
      const m = await this.findMovie(id);
      if (m.id && !m.hasFile) await api.put(`/movie/${m.id}`, { ...m, monitored: false });
    } else {
      const s = await this.findSeries(id);
      if (s.id) {
        const missing = await api.get(`/wanted/missing?page=1&pageSize=500&monitored=true&seriesIds=${s.id}`);
        const episodeIds = missing.records.filter(e => e.seriesId === s.id).map(e => e.id);
        if (episodeIds.length) await api.put('/episode/monitor', { episodeIds, monitored: false });
        // Seasons with nothing downloaded go back to "not requested".
        const fresh = await api.get(`/series/${s.id}`);
        let changed = false;
        fresh.seasons.forEach(x => {
          if (x.monitored && !(x.statistics && x.statistics.episodeFileCount)) { x.monitored = false; changed = true; }
        });
        if (changed) await api.put(`/series/${s.id}`, fresh);
      }
    }
    return { ok: true };
  }
}

module.exports = MediaService;
