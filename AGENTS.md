# AGENTS.md

Guía para asistentes de código que trabajan en este repositorio: el tema de una tienda Riqra.

## Qué es

Un tema es Liquid que la tienda valida, guarda y renderiza. Aquí no hay servidor ni compilación,
salvo el CSS. El dialecto es el de Shopify OS 2.0, con los mismos nombres de etiquetas, filtros,
objetos y tipos de setting, y con las diferencias que se listan abajo.

## Estructura

```text
config/settings_schema.json     settings globales; la entrada theme_info es obligatoria
config/settings_data.json       valores de esos settings (opcional)
templates/{index,product,collection,search,cart,page}.json
templates/{blog,article}.json   lista de entradas del blog y cada entrada (opcionales)
templates/{product,collection}.<sufijo>.json   plantillas alternativas (opcionales)
sections/*.liquid               secciones, cada una con su {% schema %}
sections/header-group.json      grupo de encabezado
sections/footer-group.json      grupo de pie
snippets/*.liquid               parciales para {% render %}
assets/                         theme.css y theme.js se enlazan solos; el resto con asset_url
dev/tailwind.css                entrada de Tailwind; no se sube
```

La tienda rechaza un tema que rompa cualquiera de estas reglas:

- Solo existen esas cinco carpetas. No hay `layout/`, `locales/` ni `blocks/`: el framework es
  dueño del documento HTML, los textos van en español dentro del Liquid y los bloques se declaran
  en el `{% schema %}` de cada sección.
- Las seis plantillas y los dos grupos son obligatorios. Todas las plantillas son JSON: no hay
  plantillas `.liquid` ni `404.json`.
- Solo `product` y `collection` admiten plantillas alternativas, como `product.ropa.json`. El sufijo
  va en minúsculas, números y guiones, y un `name` en la raíz del archivo es el nombre que muestra
  el admin.
- `sections/*.liquid` y `snippets/*.liquid` se nombran en kebab-case.
- Una sección lleva un solo `{% schema %}`; un snippet no lleva ninguno.
- `{% render %}` solo puede nombrar un snippet que existe.
- Una plantilla o un grupo solo puede usar tipos de sección y de bloque que existen.

## Cómo comprobar tu trabajo

1. `riqra theme check` corre la validación que corre la tienda. Ejecútalo antes de dar un cambio
   por terminado; con `--output json` el resultado es legible por programa.
2. Si agregaste o cambiaste clases de Tailwind, ejecuta `npm run build:css` y deja el
   `assets/theme.css` generado en el mismo cambio. La tienda no ejecuta Tailwind.
3. `riqra theme push --development` sube el tema al tema de desarrollo de esta máquina.

`riqra theme dev` hace ese envío en cada guardado y sirve la tienda con el tema en
`http://127.0.0.1:9292`. No termina por sí solo: si no está ya corriendo, ejecútalo en segundo
plano. Su salida dice qué archivo envió y, si la tienda rechazó uno, por qué.

No ejecutes `riqra theme publish`, ni `riqra theme push` con `--live`, `--allow-live` o
`--publish`, ni `riqra theme dev` con `--allow-live`, salvo que te lo pidan: cambian lo que ven
los compradores de la tienda.

## Lo que personaliza el comerciante

Estos archivos son también lo que el comerciante edita desde el admin:
`templates/{index,product,collection,search,cart,blog,article}.json`, las plantillas alternativas,
`sections/{header,footer}-group.json` y `config/settings_data.json`. `riqra theme pull` los trae como estén en la tienda, y
`riqra theme push` los reemplaza con los del repositorio. En una tienda en uso se dejan fuera del
despliegue con `--ignore` o `.riqraignore`; no los subas por tu cuenta.

## Convenciones al escribir Liquid

- `assets/theme.css` y `assets/theme.js` se enlazan automáticamente en todas las páginas. No hay
  `theme.liquid` donde enlazar nada a mano.
- Cada sección se renderiza dentro de `<div id="riqra-section-{id}">`. El evento de refresco es
  `riqra:section:load` y el de cambios en el carrito es `riqra:cart-changed`.
- Todo precio es un entero en centavos. Se muestra con `| money`.
- `{% render %}` es aislado: el snippet ve los globales (`settings`, `cart`, `shop`) y los
  argumentos que recibe, pero no las variables locales de la sección ni recursos como `product` o
  `collection`, salvo que se pasen como argumentos. No nombres un argumento como un global ni como
  una propiedad de Liquid (`size`): usa `card_size`, `items_per_row`.
- `{% paginate %}` es por cursor: el drop `paginate` trae `page_size`, `next` y `previous`, sin
  páginas numeradas.
- `{% form %}` no acepta atributos. Envuélvelo en un contenedor propio para darle estilo.
- Un producto está en oferta cuando `compare_at_price > price`. No hay objeto de promociones.
- `request.query` no existe. Los enlaces de filtros y orden vienen ya armados en
  `collection.filters[*].values[*].url` y `collection.sort_options[*].url`.
- El carrito se lee y se escribe con `GET /cart.js` y `POST /cart/{add,change,update,clear}.js`,
  con el parámetro opcional `sections` para recibir secciones ya renderizadas en la respuesta.

## Dialecto Liquid

El núcleo de Liquid está completo: `if`, `unless`, `case`, `for`, `assign`, `capture`, `liquid`,
`echo`, `raw`, `comment`, `cycle`, `tablerow`, `render`, y los filtros estándar de texto, arreglos,
números, `date` y `json`. Las tablas listan lo que el dialecto agrega y lo que no existe.

- Etiquetas que agrega: `{% schema %}`, `{% form %}`, `{% paginate %}`, `{% style %}`, `{% stylesheet %}`, `{% javascript %}`, `{% section %}`, `{% sections %}`.
- Filtros que agrega: `asset_url`, `image_url`, `image_tag`, `stylesheet_tag`, `script_tag`, `link_to`, `handleize`, `money`, `money_with_currency`, `money_without_trailing_zeros`, `points`, `color_darken`, `color_lighten`, `time_tag`, `link_to_tag`, `link_to_add_tag`, `link_to_remove_tag`, `highlight_active_tag`, `default_errors`, `subscription_options`, `escape`.
- Objetos: `shop`, `settings`, `cart`, `collections`, `categories`, `blogs`, `articles`, `current_tags`, `linklists`, `suggested_products`, `favorites`, `shopping_locations`, `request`, `routes`, `template`, `section`, `block`, `product`, `collection`, `search`, `page`, `blog`, `article`, `comment`, `form`, `paginate`, `breadcrumbs`.

| No existe | En su lugar |
| --- | --- |
| Etiqueta `{% include %}` | usa {% render %} (aislado, como Shopify moderno) |
| Etiqueta `{% layout %}` | el framework es dueño del documento; no hay theme.liquid |
| Filtro `t` | los temas v1 llevan textos en español inline (sin locales/) |
| Filtro `asset_img_url` | usa image_url sobre un asset del tema |
| Objeto `metafields` | sin metafields en v1; usa settings del tema |
| Objeto `localization` | temas v1 en español, sin selector de idioma |
| Objeto `customer` | las páginas de cuenta son del framework, no del tema |
| Objeto `selling_plan` | usa product.subscription y el filtro subscription_options |

## Más

- [Anatomía de un tema](https://docs.riqra.com/desarrolladores/temas/anatomia-de-un-tema)
- [Secciones y schema](https://docs.riqra.com/desarrolladores/temas/secciones-y-schema)
- [Objetos de Liquid](https://docs.riqra.com/desarrolladores/temas/objetos-liquid): cada objeto y
  sus propiedades.
- [Carrito AJAX y secciones](https://docs.riqra.com/desarrolladores/temas/cart-ajax-y-secciones)
- [Viniendo de Shopify](https://docs.riqra.com/desarrolladores/temas/viniendo-de-shopify)
