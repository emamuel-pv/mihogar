# Mi Hogar — contexto para Claude

App de economía del hogar para la mamá de Emanuel (Cali, Colombia), en pesos (COP). Es una adaptación de YouWallet (`C:\Claude Projects\YouWallet`). Publicada con GitHub Pages en https://emamuel-pv.github.io/mihogar/ (repo `emamuel-pv/mihogar`, rama `main`, carpeta raíz).

Responde siempre en español de Colombia, claro y directo. La usuaria final no es técnica: textos sencillos y amables.

## Cómo está hecha

- App: un solo `index.html` (HTML + CSS + JS sin frameworks ni build). Mismo estilo "carbón + cobre" que YouWallet.
- **Inicio de sesión obligatorio** (correo y contraseña con Supabase Auth). Sin sesión solo se ve la pantalla de entrada. Al cerrar sesión (o si la sesión vence) se borra la copia local (`clearLocal()`).
- Datos: copia local en IndexedDB (base `mihogar`, store `kv`) + sincronización con la tabla `hogar_registros` (mismo formato que `registros` de YouWallet: `user_id`, `coll`, `id`, `data` jsonb, `deleted`, `updated_at`).
- Supabase: **el mismo proyecto de YouWallet** (`nhaxqqujbtxqurftyoex`); todo lo de Mi Hogar empieza por `hogar_`. Las migraciones de `supabase/migrations/` se aplican **a mano** en el SQL Editor (la integración de GitHub de ese proyecto es del repo youwallet).
- Colecciones: `accounts`, `txns`, `cats`, `budgets`, `goals`, `debts`, `bills` y `settings`. Se quitó la pestaña Clientes de YouWallet.
- Ahorros y cadenas (Planear → Ahorros) se guardan en `goals` con `kind: "ahorro"` o `"cadena"`; usan los mismos `moves` de las metas (`amt` > 0 sale de la cuenta, < 0 vuelve). La cadena tiene `cycles: [{id, start "YYYY-MM", months, cuota, pot}]` y sus movimientos llevan `c` (ciclo) y `t` ("cuota" | "retiro"). Los movimientos con `d: null` son anteriores a la app y no tienen cuenta. El mes en que le dan la plata no paga cuota: una cadena de N meses tiene N − 1 cuotas (`cycleNeed`), y `cycleSlots` reparte cuotas y retiro por meses (mismo cálculo en el bot).
- Pestañas: Inicio (panel con gráficas: flujo 6 meses, en qué se va la plata, con qué se pagó, deudas y tarjetas), Movimientos, Planear (presupuestos, metas, deudas con abonos), Agenda.

## Bot de Telegram

- Función de Supabase `supabase/functions/hogar-telegram/index.ts` (Deno), con `verify_jwt = false`.
- Recibe notas de voz, fotos de facturas (registra el total como un gasto) o texto; Gemini (`GEMINI_MODEL`, por defecto `gemini-3.5-flash-lite`) devuelve JSON con los movimientos y la función los guarda en `hogar_registros` con `via: "telegram"`. Tipos: gasto, ingreso, aporte_ahorro y retiro_ahorro (ahorros, metas y cuotas o retiro de cadenas), abono_deuda (agrega `{d, amt, tid}` a `payments` de la deuda y un movimiento), pago_tarjeta y transferencia. Cada respuesta trae botón "Deshacer" (`u:<id>`).
- Comandos: `/resumen`, `/saldos`, `/deudas`, `/ayuda`.
- Vincular: la app crea un código en `hogar_telegram_codes` (15 min); el bot recibe `/start CODIGO` y guarda `hogar_telegram (chat_id → user_id)`.
- Secretos de la función: `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY` (y opcional `GEMINI_MODEL`). El secreto del webhook se deriva del token. Para conectar el webhook se abre `…/functions/v1/hogar-telegram?setup=1`.
- El nombre del bot está en la constante `TG_BOT` de `index.html`.

## Asistente dentro de la app (beta)

- Solo lo ven las cuentas que están en la tabla `hogar_beta` (migración `20261204120000_hogar_beta.sql`). Las cuentas se agregan a mano en el SQL Editor; los correos no van en el repositorio.
- En Inicio aparece la tarjeta "Asistente": graba audio (WAV 16 kHz hecho en el navegador, máx. 90 s) o abre la cámara para la factura (JPEG reducido a 1600 px). No acepta texto.
- La app llama a la misma función `hogar-telegram` con `?app=interpret` o `?app=undo`, enviando el token de la sesión. La función verifica el token y que la cuenta esté en `hogar_beta`, usa el mismo `interpret()` + `apply()` del bot y guarda con `via: "app"`. Orígenes permitidos (CORS) en `APP_ORIGINS`.

## Antes de subir cambios

1. Revisa la sintaxis del script (extrae el `<script>` y corre `node --check`). Para la función: `npx deno check supabase/functions/hogar-telegram/index.ts`.
2. Sube el número de `CACHE` en `sw.js` (ahora `mihogar-v8`).
3. Commit y push a `main`. Si cambias la función, vuelve a desplegarla en Supabase.
