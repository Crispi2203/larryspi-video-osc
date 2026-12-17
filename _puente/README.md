# LarrysPi OSC Bridge

Puente para LarrysPiVideoOSC: recibe OSC (UDP y TCP) de grandMA3, QLab u otros sistemas y timecode Art-Net (ArtTimeCode, puerto UDP 6454) y lo reenvía por WebSocket a la app. También sirve la propia app en la red local, para usarla sin internet.

El timecode LTC no pasa por el puente: lo lee la propia app desde la tarjeta de sonido (pestaña Timecode).

Se puede usar de dos maneras:

- **Ejecutable** para Windows, Mac o Linux: un solo archivo que lleva dentro el puente y la app. No hace falta instalar nada. Se descarga del repositorio en GitHub, en **Releases → Puente (Windows, Mac y Linux)**.
- **Con Node.js 18 o superior** ([nodejs.org](https://nodejs.org), versión LTS): esta carpeta, o `LarrysPiVideoOSC-puente.zip`, sin dependencias.

## Ejecutable

| Ordenador | Descarga | La primera vez |
| --- | --- | --- |
| Windows 10 u 11 | `LarrysPi-Puente-Windows.zip` | Si sale «Windows protegió su PC», pulsa **Más información → Ejecutar de todas formas**. Cuando el firewall pregunte, marca **Redes privadas** y pulsa **Permitir** |
| Mac con chip Apple o con Intel (macOS 13.5 o posterior) | `LarrysPi-Puente-Mac-AppleSilicon.zip` o `LarrysPi-Puente-Mac-Intel.zip` | macOS lo bloquea: ve a **Ajustes del Sistema → Privacidad y seguridad** y pulsa **Abrir igualmente** junto a LarrysPi-Puente |
| Linux en PC, o Raspberry Pi de 64 bits | `LarrysPi-Puente-Linux-x64.zip` o `LarrysPi-Puente-Linux-arm64.zip` | `./LarrysPi-Puente` en la carpeta descomprimida |

Descomprime el zip y abre `LarrysPi-Puente` (en Windows, `LarrysPi-Puente.exe`) con doble clic. Se abre una ventana con las mismas direcciones que la versión con Node; déjala abierta mientras grabas. Si el puente no puede arrancar (por ejemplo, porque ya hay otro abierto), la ventana espera a que pulses Intro para que se pueda leer el aviso.

- Acepta las mismas opciones que `node bridge.js` (`LarrysPi-Puente --help`).
- OSC de prueba sin mesa, desde otra ventana: `LarrysPi-Puente --send-test --demo`. Después de `--send-test` van las mismas opciones que en `send-test.js`.
- Sirve la app que lleva dentro, la de la versión con la que se creó. Con `--app <carpeta>` sirve otra.
- Guarda los certificados en la carpeta del usuario: `%APPDATA%\LarrysPi-Puente\certs` en Windows, `~/Library/Application Support/LarrysPi-Puente/certs` en Mac y `~/.config/larryspi-puente/certs` en Linux. La ventana muestra cuál usa. Para seguir con los certificados de la versión con Node (y que los móviles no tengan que volver a aceptarlos), copia su carpeta `certs` al lado del ejecutable.

Los ejecutables no llevan firma de un desarrollador registrado (en Mac llevan firma «ad hoc»): por eso Windows y macOS avisan la primera vez.

## Con Node.js: arrancar

| Sistema | Cómo |
| --- | --- |
| Windows | Doble clic en `start-bridge.bat` (si el firewall pregunta, permite redes privadas) |
| macOS | Doble clic en `start-bridge.command` (si macOS lo bloquea: Ajustes del Sistema → Privacidad y seguridad → Abrir igualmente) |
| Linux / Raspberry Pi | `node bridge.js` en esta carpeta |

La ventana muestra la IP del equipo y las direcciones:

- `http://localhost:8080`: la app en este mismo ordenador.
- `https://IP:8443`: la app en el móvil o la tablet (acepta el aviso del certificado la primera vez).
- `ws://IP:8080/osc` y `wss://IP:8443/osc`: conexión de la app (la hace sola).

En la grandMA3 y en QLab pon como destino la IP del equipo y el puerto de cada fuente (por defecto MA3 = 8000 y QLab = 8001). La app abre esos puertos al conectarse.

El puente sirve también la app (modo sin internet) si encuentra una carpeta `public/` a su lado, como en `LarrysPiVideoOSC-puente.zip`, o la carpeta `app/` del proyecto completo.

## Opciones

```
node bridge.js --osc 8000,8001     # puertos OSC abiertos siempre
node bridge.js --bind 10.0.0.20    # escuchar OSC solo en esa interfaz
node bridge.js --http-port 8080 --https-port 8443
node bridge.js --verbose           # muestra cada orden recibida
node bridge.js --no-tcp            # solo UDP
node bridge.js --save-dir E:\Videos    # guarda los vídeos que envía la app en otra carpeta (por ejemplo, un USB)
node bridge.js --help
```

## Guardar los vídeos en este ordenador

La app puede enviar al puente el vídeo de una toma o el render final (pestaña **Guardar**, destino «Ordenador del puente»). El puente los guarda en `Vídeos/LarrysPiVideoOSC` del usuario (en Mac, `Películas/LarrysPiVideoOSC`) y nunca sobrescribe: si el nombre ya existe, añade «(2)». La ventana del puente muestra la carpeta.

- `--save-dir <carpeta>` guarda en otra carpeta: una memoria USB conectada al ordenador o la carpeta de Google Drive, Dropbox, OneDrive o iCloud Drive del ordenador, que la sube sola a la nube.
- `--no-save` desactiva la función.

Solo pueden enviar archivos las apps conectadas al puente por WebSocket (reciben una clave distinta cada vez que arranca el puente), y solo vídeos y registros (`.mp4`, `.webm`, `.mov`, `.json`, `.csv`, `.srt`, `.vtt`, `.ass`).

## Probar sin consolas

```
node send-test.js --demo                          # MA3 en 8000 y QLab en 8001 cada pocos segundos
node send-test.js /gma3/cmd "Go+ Exec 201"        # una orden suelta (UDP, 127.0.0.1:8000)
node send-test.js --port 8001 /cue/12/start
node send-test.js --host 192.168.1.50 --tcp /test 1 2.5 hola
node send-test.js --artnet-tc                     # timecode Art-Net a este ordenador, 25 fps desde 10:00:00:00
node send-test.js --artnet-tc --host 192.168.1.255 --fps 30 --start 01:00:00:00   # en broadcast a la red
```

El puerto de timecode Art-Net (6454) solo se abre cuando la app elige «Art-Net» en la pestaña Timecode. Si otro programa de Art-Net del mismo ordenador ya lo usa en exclusiva, el puente avisa: ciérralo o arranca el puente en otro ordenador.

## Raspberry Pi: arranque automático

1. Copia el proyecto a `/home/pi/LarrysPiVideoOSC` (o ajusta las rutas y el usuario en el archivo `.service`).
2. `sudo cp larryspi-osc-bridge.service /etc/systemd/system/`
3. `sudo systemctl daemon-reload && sudo systemctl enable --now larryspi-osc-bridge`
4. Estado: `systemctl status larryspi-osc-bridge` · registro: `journalctl -u larryspi-osc-bridge -f`

Si instalaste Node con nvm, cambia `ExecStart` por la ruta completa de `node`.

## Certificados

La primera vez el puente crea la carpeta `certs/` (junto a `bridge.js`, o en la carpeta del usuario si es el ejecutable) con una autoridad local (`larryspi-ca.crt`) y el certificado del servidor, con las IP del equipo. Si cambian las IP, el certificado del servidor se rehace solo.

- Lo normal es aceptar el aviso del navegador una vez por dispositivo.
- Para no ver avisos, puedes instalar `larryspi-ca.crt` en el móvil (se descarga en `http://IP:8080/ca.crt`). Está limitada a direcciones de red local (10.x, 172.16–31.x, 192.168.x, 127.x, 169.254.x, 100.64–127.x, 2.x de Art-Net y nombres `.local`), así que no sirve para suplantar webs de internet.
- `certs/larryspi-ca.key` es la clave privada de esa autoridad: no la compartas ni la subas a ningún sitio. Si la pierdes o quieres empezar de cero, borra la carpeta `certs/` y quita el perfil del móvil.

## Crear los ejecutables

GitHub los crea solo con el flujo `.github/workflows/puente.yml` (copia en `puente.yml`) cada vez que cambian el puente o la app, y los publica en **Releases → Puente (Windows, Mac y Linux)** junto con `LarrysPiVideoOSC-puente.zip`. El ejecutable de Mac Intel se crea desde un Mac con chip Apple y el de Linux ARM desde un PC, con el Node.js de cada sistema. Cada ejecutable se prueba antes de publicarlo (`tools/smoke-test.js`), salvo el de Linux ARM. En una pull request se crean y se prueban, pero no se publican.

Para crearlos a mano hace falta Node.js 25.5 o posterior (con versiones anteriores, el script usa `npx postject`):

```
node tools/build-exe.js --app ../app                          # ejecutable para este ordenador, en dist/
node tools/build-exe.js --app ../app --zip LarrysPi-Puente.zip  # y además en un zip con instrucciones
node tools/smoke-test.js dist/LarrysPi-Puente                  # prueba rápida
node tools/build-exe.js --app ../app --source-zip              # LarrysPiVideoOSC-puente.zip (versión con Node)
```

Usa los «single executable applications» de Node.js: el script junta `bridge.js`, `send-test.js` y `lib/` en un solo archivo y le añade la app (solo `index.html`, `manifest.webmanifest`, `sw.js`, `css/`, `js/` e `icons/`). En un Mac firma el resultado con `codesign --sign -`.

## Seguridad

El puente acepta conexiones de cualquier dispositivo de la red local. Úsalo en la red del show, no en redes públicas.

Un dispositivo conectado al puente puede enviarle vídeos (solo vídeo y subtítulos, a la carpeta de vídeos, sin sobrescribir nada). Si no lo necesitas, arráncalo con `--no-save`.

## Protocolo (para integradores)

Mensajes JSON por WebSocket en `/osc`:

- App → puente: `{"type":"listen","ports":[8000,8001]}`, `{"type":"ping","t0":…}`, `{"type":"selftest","port":8000}`
- Puente → app: `{"type":"info",…}`, `{"type":"ports","listening":[…]}`, `{"type":"pong","t0":…,"ts":…}`, `{"type":"osc","port":8000,"ip":"…","from":"ip:puerto","proto":"udp","ts":…,"address":"/gma3/cmd","args":[{"t":"s","v":"Go+ Exec 201"}]}`

`ts` es la hora de llegada al puente (ms); la app la convierte a su propio reloj con los `ping`/`pong`.
