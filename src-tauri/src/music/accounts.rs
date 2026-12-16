//! Biblioteca de Spotify y Apple Music con la sesión que la persona abrió en
//! la página oficial del servicio (como Mochy). FoYu nunca ve la contraseña:
//! solo usa el permiso temporal de esa página, lo guarda en memoria mientras
//! la app está abierta y no lo envía a ningún otro sitio.

use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::innertube::InnerTube;
use super::library::{Collection, Row};
use super::MusicEngine;

// La API pública de Spotify rechaza (429) el permiso de su página web, así que
// se usa la misma vía que la página: consultas guardadas de "pathfinder".
const PATHFINDER: &str = "https://api-partner.spotify.com/pathfinder/v2/query";
/// Consultas de la página de Spotify (dic 2026); el script manda las vigentes.
const SPOTIFY_QUERIES: [(&str, &str); 3] = [
    ("libraryV3", "83c39c86ce0bd2f045ba068154ef1bf7a75483951fa1c7f1bf28a77b9540f38c"),
    ("fetchLibraryTracks", "087278b20b743578a6262c2b0b4bcd20d879c503cc359a2285baf083ef944240"),
    ("fetchPlaylistContents", "9d10e82a075b6d371a5a8161fc8b1b802ca55971d52bb79d127a0251a432c57e"),
];
const APPLE_API: &str = "https://amp-api.music.apple.com";
const LIKES_ID: &str = "likes";
const MAX_PAGES: usize = 60;

/// Permiso capturado de la página del servicio.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Auth {
    Spotify {
        token: String,
        #[serde(rename = "clientToken")]
        client_token: String,
        #[serde(default)]
        hashes: std::collections::HashMap<String, String>,
    },
    Apple { dev: String, user: String },
    /// Cookies de music.youtube.com (las lee la app, no la página).
    Youtube { cookies: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteList {
    pub id: String,
    pub name: String,
    pub count: Option<u64>,
    pub liked: bool,
    pub image: Option<String>,
    pub owner: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccountLibrary {
    pub name: Option<String>,
    pub lists: Vec<RemoteList>,
}

static SESSION: Mutex<Option<Auth>> = Mutex::new(None);

pub fn remember(auth: Auth) {
    *SESSION.lock().unwrap_or_else(|e| e.into_inner()) = Some(auth);
}

fn session() -> Result<Auth, String> {
    SESSION
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .ok_or_else(|| "Vuelve a iniciar sesión en el servicio".to_string())
}

fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())
}

fn request(http: &reqwest::Client, auth: &Auth, url: &str) -> reqwest::RequestBuilder {
    let builder = http.get(url).header("Accept", "application/json");
    match auth {
        Auth::Spotify { token, .. } => builder.bearer_auth(token),
        Auth::Youtube { .. } => builder,
        Auth::Apple { dev, user } => builder
            .bearer_auth(dev)
            .header("Media-User-Token", user)
            .header("Origin", "https://music.apple.com")
            .header("Referer", "https://music.apple.com/"),
    }
}

/// `Ok(None)` cuando el servicio responde 403/404 (para probar otra ruta).
async fn get_json(http: &reqwest::Client, auth: &Auth, url: &str) -> Result<Option<Value>, String> {
    read(request(http, auth, url).send().await).await
}

async fn read(sent: reqwest::Result<reqwest::Response>) -> Result<Option<Value>, String> {
    let response = sent.map_err(|_| NETWORK.to_string())?;
    match response.status().as_u16() {
        200..=299 => response.json().await.map(Some).map_err(|_| UNREADABLE.to_string()),
        401 => Err("La sesión terminó. Vuelve a iniciar sesión.".to_string()),
        400 | 403 | 404 => Ok(None),
        429 => Err("El servicio pidió esperar un momento. Inténtalo en un minuto.".to_string()),
        code => Err(format!("El servicio respondió {code}")),
    }
}

const NETWORK: &str = "No se pudo conectar con el servicio";
const UNREADABLE: &str = "No se pudo leer tu biblioteca";

/// Comprueba que el permiso sea de una cuenta (y no el anónimo de la página).
pub async fn verify(auth: &Auth) -> bool {
    let Ok(http) = http() else { return false };
    match auth {
        Auth::Spotify { .. } => matches!(
            library_page(&http, auth, 0, 1).await,
            Ok(Some(page)) if page.pointer("/data/me/libraryV3").is_some()
        ),
        Auth::Apple { .. } => matches!(
            get_json(&http, auth, &format!("{APPLE_API}/v1/me/storefront")).await,
            Ok(Some(_))
        ),
        // Me gusta ("LM") solo aparece con la sesión iniciada.
        Auth::Youtube { cookies } => match InnerTube::with_account(cookies.clone()) {
            Ok(engine) => engine.account_playlists().await.is_ok_and(|l| l.iter().any(|(id, ..)| id == "LM")),
            Err(_) => false,
        },
    }
}

async fn pathfinder(http: &reqwest::Client, auth: &Auth, name: &str, variables: Value) -> Result<Option<Value>, String> {
    let Auth::Spotify { token, client_token, hashes } = auth else { return Ok(None) };
    let hash = hashes
        .get(name)
        .map(String::as_str)
        .or_else(|| SPOTIFY_QUERIES.iter().find(|(n, _)| *n == name).map(|(_, h)| *h))
        .unwrap_or_default();
    let body = serde_json::json!({
        "variables": variables,
        "operationName": name,
        "extensions": { "persistedQuery": { "version": 1, "sha256Hash": hash } },
    });
    let sent = http
        .post(PATHFINDER)
        .bearer_auth(token)
        .header("client-token", client_token)
        .header("app-platform", "WebPlayer")
        .header("Accept", "application/json")
        .json(&body)
        .send()
        .await;
    Ok(read(sent).await?.filter(|page| !page["data"].is_null()))
}

async fn library_page(http: &reqwest::Client, auth: &Auth, offset: usize, limit: usize) -> Result<Option<Value>, String> {
    let variables = serde_json::json!({
        "filters": [], "order": null, "textFilter": "", "features": ["LIKED_SONGS"],
        "limit": limit, "offset": offset, "flatten": true, "expandedFolders": [],
        "folderUri": null, "includeFoldersWhenFlattening": false,
    });
    pathfinder(http, auth, "libraryV3", variables).await
}

/// Me gusta primero y después las playlists de la cuenta.
pub async fn lists() -> Result<AccountLibrary, String> {
    let auth = session()?;
    let http = http()?;
    let mut result = Vec::new();
    let mut account = None;
    match &auth {
        Auth::Spotify { .. } => {
            let mut offset = 0;
            for _ in 0..MAX_PAGES {
                let Some(page) = library_page(&http, &auth, offset, 50).await? else { break };
                let items = page.pointer("/data/me/libraryV3/items").and_then(Value::as_array).cloned().unwrap_or_default();
                for item in &items {
                    let data = &item["item"]["data"];
                    let uri = str_at(data, "/uri").unwrap_or_default();
                    let liked = uri == "spotify:collection:tracks";
                    let Some(id) = (if liked { Some(LIKES_ID) } else { uri.strip_prefix("spotify:playlist:") }) else { continue };
                    result.push(RemoteList {
                        id: id.to_string(),
                        name: if liked { "Canciones que te gustan".into() } else { str_at(data, "/name").unwrap_or_else(|| "Playlist".into()) },
                        count: data.get("count").and_then(Value::as_u64),
                        liked,
                        image: ["/image/sources/0/url", "/images/items/0/sources/0/url"]
                            .iter()
                            .find_map(|p| str_at(data, p)),
                        owner: str_at(data, "/ownerV2/data/name"),
                    });
                    // Sus propias playlists dicen de quién es la cuenta.
                    if account.is_none() && data.pointer("/currentUserCapabilities/canEditItems").and_then(Value::as_bool) == Some(true) {
                        account = str_at(data, "/ownerV2/data/name");
                    }
                }
                offset += items.len();
                let total = page.pointer("/data/me/libraryV3/totalCount").and_then(Value::as_u64).unwrap_or(0);
                if items.is_empty() || offset as u64 >= total {
                    break;
                }
            }
            result.sort_by_key(|list| !list.liked);
        }
        Auth::Apple { .. } => {
            let mut next = Some("/v1/me/library/playlists?limit=100".to_string());
            let mut pages = 0;
            while let Some(path) = next.take() {
                pages += 1;
                let Some(page) = get_json(&http, &auth, &format!("{APPLE_API}{path}")).await? else { break };
                for item in page.get("data").and_then(Value::as_array).into_iter().flatten() {
                    let Some(id) = item.get("id").and_then(Value::as_str) else { continue };
                    let liked = item.pointer("/attributes/isFavoriteSongs").and_then(Value::as_bool) == Some(true);
                    result.push(RemoteList {
                        id: id.to_string(),
                        name: if liked {
                            "Canciones favoritas".into()
                        } else {
                            str_at(item, "/attributes/name").unwrap_or_else(|| "Playlist".into())
                        },
                        count: None,
                        liked,
                        image: str_at(item, "/attributes/artwork/url")
                            .map(|u| u.replace("{w}", "300").replace("{h}", "300")),
                        owner: None,
                    });
                }
                next = str_at(&page, "/next").filter(|p| p.starts_with('/') && pages < MAX_PAGES);
            }
            result.sort_by_key(|list| !list.liked);
        }
        Auth::Youtube { cookies } => {
            for (id, name, image, owner) in InnerTube::with_account(cookies.clone())?.account_playlists().await? {
                let liked = id == "LM";
                result.push(RemoteList {
                    name: if liked { "Canciones que te gustan".into() } else { name },
                    id,
                    count: None,
                    liked,
                    image,
                    owner,
                });
            }
            result.sort_by_key(|list| !list.liked);
        }
    }
    Ok(AccountLibrary { name: account, lists: result })
}

/// Canciones de las listas elegidas; las de Me gusta van a "likes".
pub async fn collections(ids: Vec<String>, names: Vec<String>) -> Result<Vec<Collection>, String> {
    let auth = session()?;
    let http = http()?;
    let mut output = Vec::new();
    for (index, id) in ids.iter().enumerate() {
        let name = names.get(index).cloned().unwrap_or_else(|| "Playlist".into());
        let (rows, kind, source, link) = match &auth {
            Auth::Spotify { .. } => {
                let likes = id == LIKES_ID;
                let rows = spotify_tracks(&http, &auth, id, likes).await?;
                let link = (!likes).then(|| format!("https://open.spotify.com/playlist/{id}"));
                (rows, if likes { "likes" } else { "playlist" }, "Spotify", link)
            }
            Auth::Youtube { cookies } => {
                let likes = id == "LM";
                let playlist = InnerTube::with_account(cookies.clone())?.playlist(id).await?;
                let rows = playlist
                    .tracks
                    .into_iter()
                    .map(|t| Row {
                        title: t.title,
                        artist: t.artist,
                        album: t.album,
                        duration_sec: t.duration_sec,
                        video_id: t.video_id,
                        thumbnail: t.thumbnail_url.unwrap_or_default(),
                    })
                    .collect();
                let link = (!likes).then(|| format!("https://music.youtube.com/playlist?list={id}"));
                (rows, if likes { "likes" } else { "playlist" }, "YouTube Music", link)
            }
            Auth::Apple { .. } => {
                let rows = apple_tracks(&http, &auth, id).await?;
                let likes = name == "Canciones favoritas";
                (rows, if likes { "likes" } else { "playlist" }, "Apple Music", None)
            }
        };
        let prefix = match auth {
            Auth::Spotify { .. } => "spotify",
            Auth::Apple { .. } => "apple",
            Auth::Youtube { .. } => "youtube",
        };
        output.push(Collection {
            id: format!("{prefix}:{id}"),
            name,
            kind: kind.to_string(),
            source: source.to_string(),
            source_link: link,
            rows,
        });
    }
    Ok(output)
}

async fn spotify_tracks(
    http: &reqwest::Client,
    auth: &Auth,
    id: &str,
    likes: bool,
) -> Result<Vec<Row>, String> {
    let (name, items, total, track) = if likes {
        ("fetchLibraryTracks", "/data/me/library/tracks/items", "/data/me/library/tracks/totalCount", "/track/data")
    } else {
        ("fetchPlaylistContents", "/data/playlistV2/content/items", "/data/playlistV2/content/totalCount", "/itemV2/data")
    };
    let mut rows = Vec::new();
    let mut offset = 0;
    for _ in 0..MAX_PAGES {
        let variables = if likes {
            serde_json::json!({ "offset": offset, "limit": 50 })
        } else {
            serde_json::json!({ "uri": format!("spotify:playlist:{id}"), "offset": offset, "limit": 100, "includeEpisodeContentRatingsV2": false })
        };
        let Some(page) = pathfinder(http, auth, name, variables).await? else {
            return Err("Spotify no dejó leer esa playlist".to_string());
        };
        let entries = page.pointer(items).and_then(Value::as_array).cloned().unwrap_or_default();
        for entry in &entries {
            let Some(data) = entry.pointer(track) else { continue };
            if data.get("__typename").and_then(Value::as_str).is_some_and(|t| t != "Track") {
                continue;
            }
            let Some(title) = str_at(data, "/name") else { continue };
            let artist = data
                .pointer("/artists/items")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|a| a.pointer("/profile/name")?.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let millis = ["/duration/totalMilliseconds", "/trackDuration/totalMilliseconds"]
                .iter()
                .find_map(|p| data.pointer(p)?.as_f64())
                .unwrap_or(0.0);
            rows.push(Row {
                title,
                artist,
                album: str_at(data, "/albumOfTrack/name").unwrap_or_default(),
                duration_sec: millis / 1000.0,
                ..Row::default()
            });
        }
        offset += entries.len();
        if entries.is_empty() || offset as u64 >= page.pointer(total).and_then(Value::as_u64).unwrap_or(0) {
            break;
        }
    }
    Ok(rows)
}

async fn apple_tracks(http: &reqwest::Client, auth: &Auth, id: &str) -> Result<Vec<Row>, String> {
    let mut rows = Vec::new();
    let mut next = Some(format!("/v1/me/library/playlists/{id}/tracks?limit=100"));
    let mut pages = 0;
    while let Some(path) = next.take() {
        pages += 1;
        let Some(page) = get_json(http, auth, &format!("{APPLE_API}{path}")).await? else { break };
        for item in page.get("data").and_then(Value::as_array).into_iter().flatten() {
            let Some(title) = str_at(item, "/attributes/name") else { continue };
            rows.push(Row {
                title,
                artist: str_at(item, "/attributes/artistName").unwrap_or_default(),
                album: str_at(item, "/attributes/albumName").unwrap_or_default(),
                duration_sec: item
                    .pointer("/attributes/durationInMillis")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
                    / 1000.0,
                ..Row::default()
            });
        }
        next = str_at(&page, "/next").filter(|p| p.starts_with('/') && pages < MAX_PAGES);
    }
    Ok(rows)
}

fn str_at(value: &Value, pointer: &str) -> Option<String> {
    value
        .pointer(pointer)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Página de inicio de sesión y script que avisa a FoYu cuando la página ya
/// tiene un permiso de cuenta. Avisa navegando a `https://foyu.capture/`,
/// que la ventana cancela sin salir de la página.
pub fn login_page(service: &str) -> Option<(&'static str, &'static str)> {
    match service {
        "spotify" => Some((
            "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F",
            SPOTIFY_SCRIPT,
        )),
        "apple" => Some(("https://music.apple.com/library/all-playlists", APPLE_SCRIPT)),
        "youtube" => Some((
            // Pasa por youtube.com/signin para que YouTube reciba la sesión de Google.
            "https://accounts.google.com/ServiceLogin?service=youtube&uilel=3&passive=true&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue%26app%3Ddesktop%26next%3Dhttps%253A%252F%252Fmusic.youtube.com%252F",
            YOUTUBE_SCRIPT,
        )),
        _ => None,
    }
}

/// Avisa cuando music.youtube.com ya tiene la sesión iniciada; las cookies
/// las lee la app (la página no puede ver las protegidas).
const YOUTUBE_SCRIPT: &str = r#"(function(){
  if (window.__foyu || location.host !== 'music.youtube.com') return; window.__foyu = 1;
  var timer = setInterval(function () {
    try {
      if (window.ytcfg && window.ytcfg.get('LOGGED_IN') === true) {
        clearInterval(timer);
        location.href = 'https://foyu.capture/?d=' + encodeURIComponent('{"kind":"youtube","cookies":""}');
      }
    } catch (e) {}
  }, 1000);
})();"#;

const SPOTIFY_SCRIPT: &str = concat!(
    "(function(){ if (window.__foyu || location.host !== 'open.spotify.com') return; window.__foyu = 1;",
    r#"
  var sent = {}, auth = null, client = null, hashes = null;
  function send() {
    if (!auth || !client || !hashes) return;
    var k = JSON.stringify({ kind: 'spotify', token: auth, clientToken: client, hashes: hashes });
    if (sent[k]) return;
    sent[k] = 1;
    location.href = 'https://foyu.capture/?d=' + encodeURIComponent(k);
  }
  // Las consultas cambian con cada versión de la página: se leen de su código.
  function findHashes() {
    var src = [].map.call(document.scripts, function (s) { return s.src; }).filter(function (s) { return /web-player\.[^/]*\.js/.test(s); })[0];
    if (!src) { hashes = {}; return send(); }
    fetch(src).then(function (r) { return r.text(); }).then(function (text) {
      var found = {}, re = /"(libraryV3|fetchLibraryTracks|fetchPlaylistContents)","query","([0-9a-f]{64})"/g, m;
      while ((m = re.exec(text))) found[m[1]] = m[2];
      hashes = found; send();
    }).catch(function () { hashes = {}; send(); });
  }
  function headerOf(headers, name) {
    if (!headers) return null;
    if (typeof headers.get === 'function') return headers.get(name);
    return headers[name] || null;
  }
  function look(headers) {
    var a = headerOf(headers, 'authorization'), c = headerOf(headers, 'client-token');
    if (a && /^Bearer /i.test(a)) auth = a.slice(7);
    if (c) client = c;
    if (auth && client && hashes === null) { hashes = undefined; findHashes(); } else send();
  }
  var originalFetch = window.fetch;
  window.fetch = function (input, init) {
    try { look(init && init.headers); look(input && input.headers); } catch (e) {}
    return originalFetch.apply(this, arguments);
  };
  var originalSet = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    try { var h = {}; h[String(name).toLowerCase()] = value; look(h); } catch (e) {}
    return originalSet.apply(this, arguments);
  };
})();"#
);

const APPLE_SCRIPT: &str = r#"(function(){ if (window.__foyu || location.host !== 'music.apple.com') return; window.__foyu = 1;
  var sent = {};
  function send(o) {
    var k = JSON.stringify(o);
    if (sent[k]) return;
    sent[k] = 1;
    location.href = 'https://foyu.capture/?d=' + encodeURIComponent(k);
  }
  setInterval(function () {
    try {
      var kit = window.MusicKit && MusicKit.getInstance && MusicKit.getInstance();
      if (kit && kit.isAuthorized && kit.musicUserToken && kit.developerToken) {
        send({ kind: 'apple', dev: kit.developerToken, user: kit.musicUserToken });
      }
    } catch (e) {}
  }, 1500);
})();"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lee_el_permiso_capturado() {
        let auth: Auth =
            serde_json::from_str(r#"{"kind":"spotify","token":"abc","clientToken":"c","hashes":{"libraryV3":"h"}}"#).unwrap();
        assert!(matches!(&auth, Auth::Spotify { token, hashes, .. } if token == "abc" && hashes["libraryV3"] == "h"));
        assert!(serde_json::from_str::<Auth>(r#"{"kind":"spotify","token":"abc"}"#).is_err());
        let auth: Auth = serde_json::from_str(r#"{"kind":"apple","dev":"d","user":"u"}"#).unwrap();
        assert!(matches!(auth, Auth::Apple { .. }));
        assert!(serde_json::from_str::<Auth>(r#"{"kind":"otro"}"#).is_err());
        assert!(login_page("spotify").is_some() && login_page("x").is_none());
    }
}
