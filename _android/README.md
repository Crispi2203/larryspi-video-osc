# LarrysPiVideoOSC para Android (APK)

La misma app web dentro de una app de Android. El móvil recibe el OSC y el timecode Art-Net por UDP directamente, sin puente, y lee el timecode LTC de una tarjeta de sonido USB conectada por OTG (o del micrófono).

## Cómo se compila

No hace falta instalar nada en el ordenador. GitHub lo compila solo con el archivo `apk.yml`, que va en `.github/workflows/apk.yml` del repositorio:

1. Copia la carpeta web (`index.html`, `css`, `js`, `icons`, `manifest.webmanifest`) dentro del APK.
2. Compila con Gradle y firma con `larryspi-release.p12`. La contraseña sale del secreto `ANDROID_KEYSTORE_PASSWORD` del repositorio.
3. Publica `LarrysPiVideoOSC.apk` en la página Releases del repositorio, en la versión «apk».

Cada vez que subes una versión nueva de la app web, el APK se vuelve a compilar con ella.

## Archivos

| Archivo | Qué hace |
|---|---|
| `app/src/main/java/.../MainActivity.java` | Abre la app web, da permisos de cámara y micrófono, elige archivos y la carpeta de guardar, y abre «Compartir» |
| `app/src/main/java/.../OscReceiver.java` | Escucha OSC por UDP en los puertos que pide la app |
| `app/src/main/java/.../ArtNetTc.java` | Escucha el puerto Art-Net (6454) y pasa a la app solo los paquetes ArtTimeCode |
| `app/src/main/java/.../LtcReader.java` | Lee el LTC con AudioRecord (tarjeta USB por OTG o micrófono), sin procesado de voz, con la hora exacta de cada fotograma |
| `app/src/main/java/.../LtcDecoder.java` | Descodificador LTC (el mismo algoritmo que `js/ltc.js`) |
| `app/src/main/java/.../FileSaver.java` | Guarda vídeos y registros en Descargas/LarrysPiVideoOSC, en la carpeta o memoria USB elegida (selector de Android, permiso que se recuerda) o los prepara para «Compartir» |
| `app/src/main/java/.../SharedFilesProvider.java` | Da a la app elegida en «Compartir» (Drive, Dropbox, WhatsApp…) acceso de solo lectura al vídeo preparado |
| `larryspi-release.p12` | Clave de firma (cifrada; la contraseña solo está en el secreto de GitHub) |
| `apk.yml` | Copia del flujo de GitHub Actions |

Guarda la contraseña de la clave en un sitio seguro. Si se pierde, los APK nuevos no se podrán instalar encima de los antiguos y habrá que desinstalar la app (se perderían las tomas guardadas en el móvil).

Para compilar a mano con Android Studio, copia antes la app web a `app/src/main/assets/www/`.

En la APK no hay inicio de sesión de Google Drive ni de Dropbox (Google lo bloquea dentro de las apps): para subir a la nube se usa «Compartir», que abre las apps de Drive, Dropbox, OneDrive… instaladas en el móvil.
