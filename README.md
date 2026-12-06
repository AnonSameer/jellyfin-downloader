# Jellyfin Downloader

A phone-friendly web app for the home server (`http://<server>:3000`).

- **Search**: find a movie or show (posters, ratings, overview) and tap **Get**. Radarr (movies) or
  Sonarr (TV) picks the best release for the quality profile (default `HD-1080p`), downloads it
  through qBittorrent, renames it, moves it into the library and tells Jellyfin to scan.
  - Shows: choose which seasons, and optionally **Get new episodes automatically**.
  - **Choose the release myself**: lists what the torrent sites have (quality, size, seeders) so you
    can pick one by hand.
- **Downloads**: progress of everything Radarr/Sonarr are downloading, with *Try a different
  release* / *Cancel*; what's still waiting for a release; what was recently added.
- **Direct**: download a file from a direct link into the direct-downloads folder (unchanged).
- The ↻ button in the corner starts a Jellyfin library scan.

The app never touches the movie/TV folders itself; Radarr and Sonarr do all file handling.

## Configuration

Copy `config/secrets.json.template` to `config/secrets.json` (gitignored) and fill in:

| Key | What |
| --- | --- |
| `radarrUrl`, `radarrApiKey` | Radarr URL and API key (Radarr → Settings → General) |
| `sonarrUrl`, `sonarrApiKey` | Sonarr URL and API key |
| `qualityProfile` | Profile used for new requests (default `HD-1080p`) |
| `jellyfinServerUrl`, `jellyfinApiKey` | For the library-scan button |
| `directDownloadPath` | Where direct downloads are saved |
| `downloadHeaders` | Extra headers sent with direct downloads (e.g. a `Referer`) |

Rebuild after changes: `docker compose up -d --build downloader` (from the server repo).

## API

All under `/api/media`:

| Method | Path | |
| --- | --- | --- |
| GET | `/search?q=&type=all\|movie\|series` | Search Radarr + Sonarr |
| GET | `/:kind/:id` | Details (`kind` = `movie` (TMDB id) or `series` (TVDB id)) |
| POST | `/:kind/:id/request` | Movie `{autoSearch}`; show `{seasons: [1,2], followNew, autoSearch}` |
| POST | `/:kind/:id/cancel` | Stop wanting a movie / a show's missing episodes |
| POST | `/series/:id/unfollow` | Stop getting new episodes |
| GET | `/:kind/:id/releases[?season=N]` | Releases to pick by hand |
| POST | `/:kind/grab` | `{guid, indexerId, id, season}` download a picked release |
| GET | `/activity` | Downloads, waiting, recently added |
| POST | `/:kind/queue/remove` | `{queueIds, retry}` cancel or try a different release |
