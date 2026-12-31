# LarrysPiVideoOSC Player {VERSION}

Versión sencilla de **LarrysPiVideoOSC** para **ver, anotar, corregir y exportar** las tomas grabadas con LarrysPiVideoOSC. No graba: no usa la cámara, el audio, el OSC ni el puente. Funciona en el navegador del ordenador, la tableta o el móvil, también sin internet una vez abierta.

**Abrir el Player:** https://crispi2203.github.io/larryspi-video-osc-player/ · LarrysPiVideoOSC (para grabar): https://video.larryspi.com

## Pestañas

| Pestaña | Qué hace |
|---|---|
| **Revisión** | Igual que en LarrysPiVideoOSC: lista de órdenes y notas con miniaturas, búsqueda, línea de tiempo, saltos de −/+ segundos configurables (manteniendo pulsado), editar órdenes y notas, **Añadir nota** (A) y **Añadir orden** (N), exportar a Excel, CSV, SRT, VTT, ASS, notas por departamento y proyecto .json. |
| **Marcas** | **Timecode externo**: mostrarlo u ocultarlo y su posición, si la toma tiene timecode grabado (Art-Net o LTC); el apartado dice si la toma abierta lo tiene. **Otras marcas**: timecode de la grabación, hora real, nombre del proyecto, letra, tamaño y margen. **Etiquetas de las notas**: nombre, color, sitio y segundos en pantalla. |
| **Render** | Crea el vídeo final con las marcas de agua, con los mismos preajustes que LarrysPiVideoOSC. |
| **Guardar** | Este dispositivo, una carpeta o memoria USB, Google Drive o Dropbox (si están configurados) y Compartir. |

## Abrir una toma grabada con LarrysPiVideoOSC

1. En **LarrysPiVideoOSC**, pestaña **Revisión**, elige la toma.
2. **Guardar o enviar vídeo**: guarda el vídeo de la toma.
3. **Exportar registro › Proyecto (.json, para reabrir)**: guarda el proyecto.
4. En el **Player**, pestaña **Revisión › Importar vídeo y registro**: elige el vídeo y el .json.

Las etiquetas de las notas del proyecto llegan con su nombre, color y sitio. Lo que corrijas en el Player (órdenes, notas, miniaturas) se puede exportar otra vez como **Proyecto (.json)** y abrir de nuevo en LarrysPiVideoOSC con **Importar vídeo y registro**.

## Sin internet

La primera vez que se abre, el Player se guarda en el dispositivo y después funciona sin conexión. También se puede instalar como app (en Chrome o Edge, «Instalar»; en iPhone, Compartir › Añadir a pantalla de inicio).

## Nube (opcional)

Para guardar en Google Drive o Dropbox, rellena `js/config.js` igual que en LarrysPiVideoOSC y añade la dirección del Player terminada en `/oauth.html` como URI de redirección autorizada en Google Cloud y en Dropbox.

## Versión y origen

El Player lleva el mismo número de versión que LarrysPiVideoOSC ({VERSION}) y sale del mismo código: se genera desde el proyecto LarrysPiVideoOSC con

```
node _player/build-player.mjs --out <carpeta de este repositorio>
```

No edites estos archivos a mano: los cambios se hacen en LarrysPiVideoOSC y se vuelve a generar el Player.
