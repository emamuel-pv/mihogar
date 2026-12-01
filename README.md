# Mi Hogar

Las cuentas de la casa en pesos colombianos: gastos, ingresos, deudas, abonos, tarjetas y efectivo, con un panel de gráficas. Se registran gastos desde la app o mandando una nota de voz o una foto de la factura a un bot de Telegram.

- App: https://emamuel-pv.github.io/mihogar/ (se entra con correo y contraseña; cada cuenta solo ve sus datos).
- Datos: Supabase (tablas `hogar_*`, protegidas con RLS). Nada de datos personales va en este repositorio.
- Bot: función de Supabase `hogar-telegram` + Gemini para entender los audios y las fotos de facturas.

## Qué incluye

- Panel: saldo disponible, deudas, ingresos/gastos/ahorro del mes, flujo de 6 meses, en qué se va la plata, con qué se pagó (efectivo, tarjetas, banco) y avance de deudas y tarjetas.
- Movimientos con categorías de la casa (mercado, servicios, arriendo, salud…).
- Ahorros (sin monto final) y cadenas de 1 a 12 meses con ciclos, cuotas y retiro.
- Deudas con abonos, tarjetas de crédito con cupo y pagos, presupuestos, metas y agenda de pagos.
- Telegram: "Gasté 85 mil en el mercado con la tarjeta" → queda anotado, con botón para deshacer. Comandos `/resumen`, `/saldos`, `/deudas`.

## Instalar en el celular

- iPhone: abrir en Safari → Compartir → **Agregar a inicio**.
- Android: abrir en Chrome → menú ⋮ → **Instalar app** o **Agregar a la pantalla principal**.
