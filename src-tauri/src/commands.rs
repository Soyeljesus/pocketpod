use crate::media::MediaStateDto;

#[cfg(not(target_os = "android"))]
use crate::media::windows_gsmtc as backend;

#[cfg(target_os = "android")]
use crate::media::android::{self as backend, AndroidMediaHandle};

use tauri::State;

// ---------------------------------------------------------------------------
// Windows / escritorio
// ---------------------------------------------------------------------------

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn get_media_state() -> MediaStateDto {
    backend::get_media_state()
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn toggle_play_pause() -> Result<(), String> {
    backend::toggle_play_pause()
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn skip_next() -> Result<(), String> {
    backend::skip_next()
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn skip_previous() -> Result<(), String> {
    backend::skip_previous()
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn seek_to(seconds: f64) -> Result<(), String> {
    backend::seek_to(seconds)
}

/// En escritorio el archivo se guarda desde el WebView.
#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn save_text_file(
    _file_name: String,
    _content: String,
    _mime_type: String,
) -> Result<bool, String> {
    Err("Guardado nativo no disponible en escritorio".to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn leave_app() {}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetState {
    pub title: String,
    pub artist: String,
    pub artwork_url: Option<String>,
    pub playing: bool,
    pub tint: String,
    pub accent: String,
    #[serde(default)]
    pub position_ms: u64,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub liked: bool,
    #[serde(default)]
    pub shuffle: bool,
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn widget_update(_state: WidgetState) {}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn widget_update(
    handle: State<'_, AndroidMediaHandle>,
    state: WidgetState,
) -> Result<(), String> {
    backend::update_widget(&handle, state)
}

// ---------------------------------------------------------------------------
// Android (el trabajo real lo hace el plugin Kotlin)
// ---------------------------------------------------------------------------

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn get_media_state(handle: State<'_, AndroidMediaHandle>) -> MediaStateDto {
    backend::get_media_state(&handle)
}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn toggle_play_pause(handle: State<'_, AndroidMediaHandle>) -> Result<(), String> {
    backend::toggle_play_pause(&handle)
}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn skip_next(handle: State<'_, AndroidMediaHandle>) -> Result<(), String> {
    backend::skip_next(&handle)
}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn skip_previous(handle: State<'_, AndroidMediaHandle>) -> Result<(), String> {
    backend::skip_previous(&handle)
}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn seek_to(handle: State<'_, AndroidMediaHandle>, seconds: f64) -> Result<(), String> {
    backend::seek_to(&handle, seconds)
}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn save_text_file(
    handle: State<'_, AndroidMediaHandle>,
    file_name: String,
    content: String,
    mime_type: String,
) -> Result<bool, String> {
    backend::save_text_file(&handle, file_name, content, mime_type)
}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn leave_app(handle: State<'_, AndroidMediaHandle>) -> Result<(), String> {
    backend::leave_app(&handle)
}

/// Si la red actual es Wi-Fi sin límite (Android). En PC se responde desde la app.
#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn network_unmetered(handle: State<'_, AndroidMediaHandle>) -> Result<bool, String> {
    backend::network_unmetered(&handle)
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn network_unmetered() -> bool {
    true
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn update_download(
    handle: State<'_, AndroidMediaHandle>,
    url: String,
    version: String,
) -> Result<(), String> {
    let handle = handle.inner().clone();
    tauri::async_runtime::spawn_blocking(move || backend::download_update(&handle, url, version))
        .await
        .map_err(|_| "update_download_failed".to_string())?
}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn update_install(handle: State<'_, AndroidMediaHandle>, version: String) -> Result<String, String> {
    backend::install_update(&handle, version)
}

/// En Windows las actualizaciones se abren en el navegador.
#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn update_download(_url: String, _version: String) -> Result<(), String> {
    Err("update_not_supported".to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command(async)]
pub fn update_install(_version: String) -> Result<String, String> {
    Err("update_not_supported".to_string())
}

// ---------------------------------------------------------------------------
// Puente de música (PocketAll)
// ---------------------------------------------------------------------------

/// Devuelve la URL y el token del servidor local de música. El frontend los
/// usa para `/search` y para el `src` del elemento `<audio>`.
#[tauri::command]
pub fn music_bridge_info(info: State<'_, crate::music::BridgeInfo>) -> crate::music::BridgeInfo {
    info.inner().clone()
}

// ---------------------------------------------------------------------------
// Importar desde la cuenta de Spotify o Apple Music (como Mochy)
// ---------------------------------------------------------------------------

/// Abre la página oficial del servicio en una ventana aparte. Cuando la
/// persona inicia sesión, la página avisa el permiso temporal; se comprueba
/// y se devuelven sus listas. La ventana no tiene acceso a FoYu.
#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn account_login(
    app: tauri::AppHandle,
    service: String,
) -> Result<crate::music::accounts::AccountLibrary, String> {
    use crate::music::accounts;
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

    let (url, script) = accounts::login_page(&service).ok_or("Servicio no disponible")?;
    if let Some(old) = app.get_webview_window("account-login") {
        let _ = old.destroy();
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Option<String>>();
    let captured = tx.clone();
    let window = WebviewWindowBuilder::new(
        &app,
        "account-login",
        WebviewUrl::External(url.parse().map_err(|_| "Dirección inválida")?),
    )
    .title(match service.as_str() {
        "spotify" => "Iniciar sesión en Spotify",
        "youtube" => "Iniciar sesión en YouTube Music",
        _ => "Iniciar sesión en Apple Music",
    })
    .inner_size(460.0, 720.0)
    .center()
    .initialization_script(script)
    .on_navigation(move |url| {
        if url.host_str() != Some("foyu.capture") {
            return true;
        }
        let data = url.query_pairs().find(|(key, _)| key == "d").map(|(_, value)| value.into_owned());
        let _ = captured.send(data);
        false
    })
    .build()
    .map_err(|e| format!("No se pudo abrir la ventana: {e}"))?;
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = tx.send(None);
        }
    });

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15 * 60);
    loop {
        let message = tokio::time::timeout_at(deadline, rx.recv())
            .await
            .map_err(|_| "Se acabó el tiempo para iniciar sesión".to_string())?;
        let Some(Some(data)) = message else {
            return Err("account_cancelled".to_string());
        };
        let Ok(mut auth) = serde_json::from_str::<accounts::Auth>(&data) else { continue };
        if let accounts::Auth::Youtube { cookies } = &mut auth {
            let url = "https://music.youtube.com/".parse().map_err(|_| "Dirección inválida")?;
            *cookies = window
                .cookies_for_url(url)
                .unwrap_or_default()
                .iter()
                .map(|c| format!("{}={}", c.name(), c.value()))
                .collect::<Vec<_>>()
                .join("; ");
        }
        // La página usa también un permiso anónimo: solo sirve el de la cuenta.
        if accounts::verify(&auth).await {
            accounts::remember(auth);
            let _ = window.destroy();
            return accounts::lists().await;
        }
    }
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn account_login(
    handle: State<'_, AndroidMediaHandle>,
    service: String,
) -> Result<crate::music::accounts::AccountLibrary, String> {
    use crate::music::accounts;
    let (url, script) = accounts::login_page(&service).ok_or("Servicio no disponible")?;
    let title = match service.as_str() {
        "spotify" => "Iniciar sesión en Spotify",
        "youtube" => "Iniciar sesión en YouTube Music",
        _ => "Iniciar sesión en Apple Music",
    };
    let handle = handle.inner().clone();
    loop {
        let worker = handle.clone();
        let data = tauri::async_runtime::spawn_blocking(move || backend::account_capture(&worker, url, script, title))
            .await
            .map_err(|_| "account_cancelled".to_string())?
            .map_err(|_| "account_cancelled".to_string())?;
        let Ok(auth) = serde_json::from_str::<accounts::Auth>(&data) else { continue };
        // La página usa también un permiso anónimo: solo sirve el de la cuenta.
        if accounts::verify(&auth).await {
            accounts::remember(auth);
            let worker = handle.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || backend::close_account_login(&worker)).await;
            return accounts::lists().await;
        }
    }
}

/// Canciones de las listas elegidas (sin el permiso: este se queda en Rust).
#[tauri::command]
pub async fn account_collections(
    ids: Vec<String>,
    names: Vec<String>,
) -> Result<Vec<crate::music::library::Collection>, String> {
    crate::music::accounts::collections(ids, names).await
}
