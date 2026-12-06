const express = require('express');
const FileUtils = require('../utils/fileUtils');

// /api/media/* : search, request and follow movies (Radarr) and shows (Sonarr).
function createMediaRoutes(mediaService) {
  const router = express.Router();

  const kindOf = value => {
    if (value === 'movie' || value === 'series') return value;
    const err = new Error('kind must be "movie" or "series"');
    err.status = 400;
    throw err;
  };

  const handle = fn => async (req, res) => {
    try {
      if (!mediaService.isEnabled()) {
        return res.status(503).json({ error: 'Radarr/Sonarr are not configured in secrets.json' });
      }
      res.json(await fn(req));
    } catch (error) {
      console.error(`❌ [${FileUtils.getCurrentTimestamp()}] ${req.method} ${req.originalUrl}: ${error.message}`);
      res.status(error.status || 502).json({ error: error.message });
    }
  };

  router.get('/status', (req, res) => res.json(mediaService.status()));

  router.get('/search', handle(req => {
    const q = (req.query.q || '').trim();
    if (!q) return { results: [], errors: [] };
    return mediaService.search(q, ['movie', 'series'].includes(req.query.type) ? req.query.type : 'all');
  }));

  router.get('/activity', handle(() => mediaService.activity()));

  router.get('/:kind/:id', handle(req => mediaService.details(kindOf(req.params.kind), Number(req.params.id))));

  // Body: movie -> { autoSearch }, series -> { seasons: [1,2], followNew, autoSearch }
  router.post('/:kind/:id/request', handle(req => {
    const kind = kindOf(req.params.kind);
    const id = Number(req.params.id);
    const b = req.body || {};
    return kind === 'movie'
      ? mediaService.requestMovie(id, { autoSearch: b.autoSearch !== false })
      : mediaService.requestSeries(id, {
          seasons: Array.isArray(b.seasons) ? b.seasons : [],
          followNew: !!b.followNew,
          autoSearch: b.autoSearch !== false
        });
  }));

  router.post('/series/:id/unfollow', handle(req => mediaService.unfollowSeries(Number(req.params.id))));

  router.post('/:kind/:id/cancel', handle(req => mediaService.cancelWanted(kindOf(req.params.kind), Number(req.params.id))));

  // Releases found for a movie / one season of a show, to pick by hand.
  router.get('/:kind/:id/releases', handle(req =>
    mediaService.releases(kindOf(req.params.kind), Number(req.params.id), Number(req.query.season))));

  router.post('/:kind/grab', handle(req => {
    const { guid, indexerId, id, season } = req.body || {};
    if (!guid || !indexerId || !id) {
      const err = new Error('guid, indexerId and id are required');
      err.status = 400;
      throw err;
    }
    return mediaService.grab(kindOf(req.params.kind), { guid, indexerId, id, season: season == null ? null : Number(season) });
  }));

  // Body: { queueIds: [..], retry: bool }
  router.post('/:kind/queue/remove', handle(req =>
    mediaService.removeDownload(kindOf(req.params.kind), (req.body && req.body.queueIds) || [], { retry: !!(req.body && req.body.retry) })));

  return router;
}

module.exports = createMediaRoutes;
