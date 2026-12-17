# Clasificación del juego oculto («Invasión de focos»)

En LarrysPiVideoOSC hay un juego escondido: **toca tres veces seguidas el logo** de arriba a la izquierda. Sin configurar nada, cada dispositivo guarda sus propias puntuaciones. Si sigues estos pasos, todas las personas que usan la app (web o APK) comparten una clasificación común cuando tienen internet.

La clasificación vive en **una hoja de cálculo de Google de tu cuenta**. Es gratis, se hace una sola vez y tarda unos 10 minutos. Esta carpeta (`_puntuacions`) no se publica en la web: GitHub Pages ignora las carpetas que empiezan por `_`.

## 1. Crea la hoja

1. Entra en Google con la cuenta que quieras usar y abre <https://sheets.new>.
2. Ponle un nombre arriba a la izquierda, por ejemplo `LarrysPi ranking`.

## 2. Pega el código

1. En la hoja: menú **Extensiones → Apps Script**.
2. Se abre el editor con un archivo `Código.gs`. Borra todo lo que hay.
3. Abre `Code.gs` de esta carpeta, copia todo su contenido y pégalo en el editor.
4. Arriba, cambia «Proyecto sin título» por `LarrysPi ranking`.
5. Pulsa el icono del disquete (**Guardar proyecto**).

## 3. Publícalo como aplicación web

1. Botón azul **Implementar → Nueva implementación**.
2. Junto a «Seleccionar tipo», pulsa la rueda dentada y elige **Aplicación web**.
3. Rellena:
   - **Descripción:** `v1`
   - **Ejecutar como:** **Yo** (tu correo)
   - **Quién tiene acceso:** **Cualquier usuario**
4. Pulsa **Implementar** y después **Autorizar acceso**.
5. Elige tu cuenta. Google avisará de que «Google no ha verificado esta aplicación»: es normal, porque el script lo has creado tú. Pulsa **Configuración avanzada → Ir a LarrysPi ranking (no seguro) → Permitir**. El script solo pide acceso a esta hoja.
6. Copia la **URL de la aplicación web**. Termina en `/exec`.

## 4. Comprueba que funciona

Pega la URL en el navegador. Debe aparecer:

```
{"ok":true,"name":"LarrysPiVideoOSC ranking","version":1}
```

Añade `?action=top` al final de la URL. Debe aparecer `{"ok":true,"total":0,"top":[]}`, y en la hoja aparecerá la pestaña **Puntuacions**.

## 5. Pon la URL en la app

1. En GitHub, abre el repositorio `larryspi-video-osc` → carpeta `js` → `config.js`.
2. Pulsa el lápiz (**Edit this file**).
3. Pega la URL entre las comillas:

   ```js
   export const LEADERBOARD_URL = 'https://script.google.com/macros/s/…/exec';
   ```

4. **Commit changes… → Commit changes**.

Qué pasa después:

- **Web (video.larryspi.com):** se actualiza en uno o dos minutos. Cada dispositivo coge la URL nueva la segunda vez que abre la app con internet.
- **APK:** el commit vuelve a compilar la APK (pestaña **Actions** y luego **Releases**, como siempre). Instala la nueva APK en los Android.
- **Puente en un ordenador:** si alguien usa la app servida por el puente, también necesita el `LarrysPiVideoOSC-puente.zip` nuevo con el `config.js` cambiado.

Cuando en el futuro subas una versión nueva de la app, no subas su `js/config.js` encima del tuyo, o vuelve a pegar la URL después.

## Cómo funciona

- Al acabar una partida, el jugador escribe su nombre (12 letras como máximo) y pulsa **Guardar**.
- Si hay internet, la puntuación se sube y aparece «Eres el número X de Y».
- Sin internet, se guarda en el dispositivo y se sube sola cuando vuelve la conexión.
- La clasificación muestra la **mejor puntuación de cada nombre**. Las mayúsculas no cuentan: «Pep» y «PEP» son el mismo jugador.
- La pestaña **Este dispositivo** muestra siempre las 10 mejores partidas guardadas en ese móvil u ordenador, con o sin clasificación común.

## Moderar

- **Borrar una puntuación:** borra su fila en la pestaña **Puntuacions** de la hoja.
- **Cambiar un nombre:** edita la celda de la columna **Nom**.

La clasificación tarda como máximo un minuto en reflejar los cambios hechos a mano.

## Si cambias el código del script

Pega el código nuevo, guarda y ve a **Implementar → Gestionar implementaciones** → lápiz → **Versión: Nueva versión → Implementar**. Así la URL no cambia y no hay que tocar `config.js`.

## Qué se guarda

Para cada partida guardada se guardan la fecha, el nombre, los puntos, la oleada, los segundos jugados, la plataforma (web o android) y un identificador aleatorio del dispositivo. No se guardan correos, direcciones IP ni ningún otro dato personal. El identificador sirve para marcar en amarillo «tus» puntuaciones y para frenar envíos repetidos, y nunca se muestra a nadie.

## Límites y trampas

- Cada dispositivo puede enviar una partida cada 15 segundos, y entre todos 60 por minuto. Si se supera, la app lo vuelve a intentar más tarde.
- El script rechaza puntuaciones imposibles para el tiempo jugado. Aun así, alguien con conocimientos podría enviar una puntuación falsa: si pasa, borra la fila.
