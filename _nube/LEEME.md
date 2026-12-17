# Google Drive y Dropbox en LarrysPiVideoOSC

Con esto, la pestaña **Guardar** de la app puede subir las tomas y los renders directamente a la cuenta de Google Drive o de Dropbox de cada usuario.

No hace falta para nada más: guardar en el dispositivo, en una carpeta o memoria USB, en el ordenador del puente o enviar con **Compartir** (Drive, Dropbox, OneDrive, iCloud, WhatsApp…) funciona sin hacer nada de esto.

Lo que sí debes saber antes:

- Los vídeos van directamente del navegador a Google o a Dropbox. No pasan por ningún servidor tuyo ni de Larry's Pi, y cada usuario conecta su propia cuenta.
- Solo funciona en la dirección pública de la app, **https://video.larryspi.com**. Ni Google ni Dropbox aceptan direcciones IP de la red local (como `https://192.168.1.20:8443`, la del puente), y Google bloquea sus inicios de sesión dentro de apps como la APK de Android. En esos casos la app muestra **Compartir**, que abre las apps de Drive o Dropbox del propio dispositivo.
- Cada servicio te da un **identificador público** (no es una contraseña: se puede ver en el código de la página). Lo pondrás en `js/config.js`. **No** copies nunca el «secreto» de Google ni el «App secret» de Dropbox: la app no los necesita.

Tiempo aproximado: 15 minutos para cada servicio. Puedes activar solo uno.

---

## 1. Google Drive

La app pide solo el permiso `drive.file`: puede crear archivos y ver **únicamente los que ha creado ella**, nunca el resto del Drive. Google lo clasifica como permiso no sensible, así que no hace falta pasar su verificación para publicarla.

1. Entra en <https://console.cloud.google.com/> con tu cuenta de Google y crea un proyecto nuevo, por ejemplo `LarrysPiVideoOSC`.
2. Activa la API: menú **APIs y servicios → Biblioteca**, busca **Google Drive API** y pulsa **Habilitar**.
3. Abre **Google Auth Platform** (en el menú, o buscando «Auth Platform» arriba). Si te pide empezar la configuración:
   - **Nombre de la aplicación**: `LarrysPiVideoOSC`. **Correo de asistencia**: el tuyo.
   - **Público (Audience)**: **Externo**.
   - **Información de contacto**: tu correo. Acepta las condiciones y pulsa **Crear**.
4. En **Acceso a datos (Data access)** pulsa **Añadir o quitar permisos**, busca `drive.file` (`.../auth/drive.file`, «Ver, editar, crear y eliminar solo los archivos de Google Drive que utilices con esta aplicación»), márcalo y guarda.
5. En **Público (Audience)** pulsa **Publicar la aplicación** para pasarla a **En producción**.
   - Si la dejas en **Prueba (Testing)**, solo podrán conectarse los correos que añadas en «Usuarios de prueba» (100 como máximo), y Google les muestra un aviso.
   - Google solo muestra el nombre y el logo de la app en su ventana si verificas la marca. Es opcional y tarda unos días laborables.
6. En **Clientes (Clients)** pulsa **Crear cliente**:
   - **Tipo de aplicación**: **Aplicación web**. Nombre: `LarrysPiVideoOSC web`.
   - **Orígenes de JavaScript autorizados**: añade `https://video.larryspi.com` (sin barra al final).
   - **URI de redirección autorizados**: déjalo vacío.
   - Pulsa **Crear** y copia el **ID de cliente**, que acaba en `.apps.googleusercontent.com`.
7. Pon ese ID en `js/config.js` (paso 3 de esta guía). Los cambios en Google pueden tardar de 5 minutos a unas horas en funcionar.

Cómo funciona después:

- La primera vez, al tocar **Conectar** o **Google Drive** en la ventana **Guardar o enviar**, se abre la ventana de Google para dar permiso.
- Los vídeos van a una carpeta **LarrysPiVideoOSC** en **Mi unidad**.
- Google da permiso para una hora. Pasada la hora, la app pide un toque (**Guardar ahora**) y vuelve a abrir la ventana de Google, que como ya diste permiso solo pide elegir la cuenta o se cierra sola. Por eso el guardado automático a Drive solo funciona dentro de esa hora; si no, la app avisa y ofrece **Guardar ahora**.

Para probar en un ordenador con `http://localhost:8080` (la app servida por el puente), Google pide usar **otro proyecto** de pruebas con ese origen: no lo añadas al cliente de producción.

---

## 2. Dropbox

La app usa una **carpeta de la app**: solo ve la carpeta `Aplicaciones/LarrysPiVideoOSC` (en inglés, `Apps/LarrysPiVideoOSC`) de cada usuario.

1. Entra en <https://www.dropbox.com/developers/apps> con tu cuenta de Dropbox y pulsa **Create app**.
   - **Choose an API**: **Scoped access**.
   - **Choose the type of access you need**: **App folder**.
   - **Name your app**: `LarrysPiVideoOSC` (tiene que ser único en Dropbox; si está cogido, por ejemplo `LarrysPi Video OSC`). Este nombre será el de la carpeta.
2. Pestaña **Permissions**: marca **files.content.write** y pulsa **Submit** abajo. (`account_info.read` ya viene marcado: sirve para mostrar el nombre de la cuenta conectada). Hazlo **antes** de conectar ninguna cuenta: si cambias los permisos después, hay que volver a conectar.
3. Pestaña **Settings**, apartado **OAuth 2**:
   - **Redirect URIs**: añade `https://video.larryspi.com/oauth.html` y pulsa **Add**. (Opcional, para probar con el puente en el mismo ordenador: `http://localhost:8080/oauth.html`.)
   - **Allow public clients (Implicit Grant & PKCE)**: **Allow**.
4. En la misma pestaña, copia el **App key** (no el App secret).
5. Una app nueva solo se puede conectar a **tu** cuenta. Para que otros usuarios conecten la suya, pulsa **Enable additional users** en la pestaña **Settings**. Así admite hasta 500 cuentas, pero en cuanto 50 cuentas la hayan conectado tienes dos semanas para pedir el estado **Production** (botón **Apply for production**, gratuito); si no, deja de admitir cuentas nuevas.
6. Pon el App key en `js/config.js` (paso 3).

Cómo funciona después:

- Al tocar **Conectar** (o **Dropbox** en la ventana **Guardar o enviar**) se abre una ventana de Dropbox. Si el navegador la bloquea, permite las ventanas emergentes para video.larryspi.com.
- La cuenta queda conectada en ese navegador hasta que pulses **Desconectar**: el guardado automático a Dropbox funciona sin tocar nada.
- Si ya existe un archivo con el mismo nombre, Dropbox guarda el nuevo como `nombre (1).webm`: nunca se sobrescribe nada.

---

## 3. Poner los identificadores en la app (GitHub)

1. En tu repositorio de GitHub, abre `js/config.js` y pulsa el lápiz (**Edit this file**).
2. Rellena las dos líneas, sin tocar el resto (si ya tienes `LEADERBOARD_URL` del juego, déjala como está):

   ```js
   export const GOOGLE_CLIENT_ID = '1234567890-abcdefg.apps.googleusercontent.com';
   export const DROPBOX_APP_KEY = 'abcd1234efgh567';
   ```

   Si tu `config.js` es de una versión anterior y no tiene esas líneas, añádelas al final.
3. **Commit changes**. En uno o dos minutos GitHub Pages publica el cambio. Recarga la app (si la tienes instalada, ciérrala y vuelve a abrirla).
4. En la pestaña **Guardar** aparecerán **Google Drive** y **Dropbox** con el botón **Conectar**.

Al actualizar la app a otra versión, **no** sustituyas tu `js/config.js` por el del paquete: perderías los identificadores.

---

## Problemas frecuentes

| Qué pasa | Qué hacer |
| --- | --- |
| No aparecen Drive ni Dropbox en la pestaña Guardar | Comprueba `js/config.js` en GitHub y recarga la app. Si la abres desde la IP del puente o desde la APK, es normal: allí no hay cuentas en la nube (usa **Compartir**). |
| Google: «Error 400: origin_mismatch» | El origen del cliente web no es exactamente `https://video.larryspi.com`. Corrígelo y espera unos minutos. |
| Google: «Acceso bloqueado» o «Esta app no se ha verificado» | La app está en **Prueba** y ese correo no es usuario de prueba, o falta publicarla (paso 1.5). |
| Dropbox: «Invalid redirect_uri» | Falta `https://video.larryspi.com/oauth.html` en **Redirect URIs**, o está mal escrito. |
| Dropbox da un error al volver de su ventana | Activa **Allow public clients (Implicit Grant & PKCE)** y comprueba el App key de `js/config.js`. |
| Dropbox: la cuenta de otra persona no puede conectar | Pulsa **Enable additional users** (paso 2.5). |
| Dropbox: «vuelve a conectar la cuenta» nada más conectarla | Falta el permiso **files.content.write**: márcalo, pulsa **Submit** y vuelve a conectar (Desconectar → Conectar). |
| La subida se corta | La app reintenta sola y continúa desde donde se quedó. Mantén la app abierta hasta que termine; si se cierra, vuelve a enviarlo. |

Cada usuario puede retirar el permiso cuando quiera: en Google, en <https://myaccount.google.com/permissions>; en Dropbox, en **Configuración → Apps conectadas**.
