# Origin

El tema base de Riqra, y el punto de partida para construir el tema de una tienda: secciones,
snippets, plantillas, configuración y assets en Liquid, con los nombres que ya conoces de Shopify
OS 2.0.

## Requisitos

- Node.js 22.12 o superior.
- Git, para `riqra theme init`.
- La CLI de Riqra: `npm install -g @riqra/cli@latest`.
- Una tienda de Riqra en la que seas propietario o administrador, o una contraseña de acceso a
  temas de ella.

## Empezar

```sh
riqra theme init mi-tema
cd mi-tema
npm install
```

`riqra theme init` copia este tema en la carpeta `mi-tema`, sin su historial de Git, y
`npm install` trae Tailwind, con el que se compila `assets/theme.css`.

## Trabajar en el tema

```sh
riqra theme dev --store mi-tienda
```

La primera vez, la CLI te pide iniciar sesión: imprime un código y abre el admin de Riqra, donde
lo autorizas. Después sube el tema a tu tema de desarrollo y te muestra la tienda con él en
`http://127.0.0.1:9292`, con sus productos, su carrito y sus cuentas. La CLI recuerda la tienda
para los siguientes comandos.

Mientras corre, lo que guardas se ve sin recargar a mano: los estilos al instante, una sección
reemplazándose en la página, y lo demás recargándola. Si la tienda rechaza un archivo, la terminal
dice por qué y la página muestra **Upload Errors**, con cada archivo rechazado, hasta que lo
corriges (con `--error-overlay silent`, sigue con la última versión válida). `p` abre un enlace de
vista previa para compartir, `e` abre el tema en el personalizador y `Ctrl+C` lo detiene.

Con una contraseña de acceso a temas no hace falta iniciar sesión: pásala con `--password` o en
`RIQRA_CLI_THEME_TOKEN`. Nunca la guardes en el repositorio.

Los demás comandos hacen una cosa y terminan:

| Para | Comando |
| --- | --- |
| Validar el tema | `riqra theme check` |
| Subirlo una vez a tu tema de desarrollo | `riqra theme push --development` |
| Subirlo como un tema nuevo, sin publicar | `riqra theme push --unpublished --theme "Mi tema"` |
| Compartir una vista previa | `riqra theme share` |
| Ver los temas de la tienda | `riqra theme list` |
| Traer los archivos de un tema | `riqra theme pull --theme <id>` |
| Publicar un tema | `riqra theme publish --theme <id>` |

`riqra help theme` lista todos los comandos y `riqra theme <comando> --help` explica cada uno.

## Estilos

`assets/theme.css` se genera con Tailwind a partir de `dev/tailwind.css`, que lee las clases que
usan `sections/`, `snippets/` y `assets/theme.js`.

```sh
npm run build:css   # compila una vez
npm run watch:css   # recompila al guardar
```

La tienda no ejecuta Tailwind: sube el CSS ya compilado. Compila y haz commit de
`assets/theme.css` antes de subir el tema. Con `riqra theme dev` corriendo, deja
`npm run watch:css` en otra terminal: la página aplica el CSS que recompila sin recargarse.

## Qué se sube

Solo las carpetas del tema: `assets/`, `config/`, `sections/`, `snippets/` y `templates/`. Lo demás
del repositorio (este README, `package.json`, `dev/`, `node_modules/`) nunca sale de tu máquina.

Para dejar archivos del tema fuera de `dev`, `push` y `pull`, lista sus rutas en un archivo
`.riqraignore`, una por línea, o usa `--ignore` y `--only`.

## Lo que personaliza el comerciante

El comerciante personaliza su tienda desde el admin, y esa personalización se lee y se escribe como
archivos del tema:

- `templates/index.json`, `product.json`, `collection.json`, `search.json`, `cart.json`,
  `blog.json` y `article.json`
- Las plantillas alternativas de producto y de colección, como `templates/product.ropa.json`
- `sections/header-group.json` y `sections/footer-group.json`
- `config/settings_data.json`

`riqra theme pull` los trae como estén en la tienda. `riqra theme push` los sobreescribe con los
tuyos: en una tienda que ya está en uso, deja esos archivos fuera del despliegue. Con
`riqra theme dev --theme-editor-sync`, lo que cambies en el personalizador sobre tu tema de
desarrollo llega a tu carpeta.

## Desplegar desde GitHub Actions

Describe cada entorno en `riqra.theme.toml`. Este despliega al tema publicado sin tocar lo que
personalizó el comerciante:

```toml
[environments.production]
store = "mi-tienda"
live = true
allow-live = true
ignore = [
  "templates/index.json",
  "templates/product.json",
  "templates/product.*.json",
  "templates/collection.json",
  "templates/collection.*.json",
  "templates/search.json",
  "templates/cart.json",
  "templates/blog.json",
  "templates/article.json",
  "sections/header-group.json",
  "sections/footer-group.json",
  "config/settings_data.json",
]
```

`live` sube al tema publicado, `allow-live` lo permite sin preguntar, porque en CI nadie puede
responder, e `ignore` deja fuera los archivos del comerciante: el despliegue no los sube ni los
borra.

En CI nadie puede autorizar un inicio de sesión, así que la CLI usa una contraseña de acceso a
temas. Un propietario o un administrador de la tienda la crea en **Configuración › Desarrolladores
› Temas**. Guárdala como el secreto `RIQRA_CLI_THEME_TOKEN` del repositorio y agrega
`.github/workflows/theme.yml`:

```yaml
name: Tema

on:
  pull_request:
  push:
    branches: [main]

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm install -g @riqra/cli@1
      - run: riqra theme check

  deploy:
    if: github.event_name == 'push'
    needs: check
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm install -g @riqra/cli@1
      - run: riqra theme push --environment production --strict
        env:
          RIQRA_CLI_THEME_TOKEN: ${{ secrets.RIQRA_CLI_THEME_TOKEN }}
```

`@riqra/cli@1` instala en cada job la última versión 1.x, así que una versión mayor nueva solo
llega cuando cambias ese número. [Despliegues desde CI](https://docs.riqra.com/desarrolladores/temas/despliegues-desde-ci)
explica qué pasa cuando la tienda rechaza un archivo y agrega una vista previa por pull request.

## Documentación

- [Primeros pasos](https://docs.riqra.com/desarrolladores/temas/primeros-pasos)
- [Ciclo de desarrollo](https://docs.riqra.com/desarrolladores/temas/ciclo-de-desarrollo)
- [Inicio de sesión](https://docs.riqra.com/desarrolladores/temas/inicio-de-sesion)
- [Objetos de Liquid](https://docs.riqra.com/desarrolladores/temas/objetos-liquid)
- [Referencia de la CLI](https://docs.riqra.com/desarrolladores/temas/referencia-cli)
- [Viniendo de Shopify](https://docs.riqra.com/desarrolladores/temas/viniendo-de-shopify)
- `AGENTS.md`, en este repositorio, resume las reglas del tema para asistentes de código.
