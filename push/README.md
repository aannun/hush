# Hush push

Piccolo servizio (Cloudflare Worker) che consegna le notifiche push di Hush.
L'app gli dice "manda questa notifica a questi telefoni". Lui la cifra, la firma con la chiave VAPID e la consegna al servizio di notifiche del telefono (Apple, Google, Mozilla).
Non salva niente.

Cosa notifica l'app:
- **Nuovo evento**: avvisa i partecipanti, tranne chi l'ha creato.
- **Siete tutti d'accordo**: avvisa i partecipanti quando un'opzione diventa unanime.

Sui voti dei singoli non parte mai nessuna notifica.

## Chiavi

- La chiave pubblica VAPID sta in `wrangler.toml` e in `../config.js`.
- La chiave privata **non** va su GitHub:
  - in locale sta in `.dev.vars` (escluso da git);
  - online è un segreto del worker.

Se perdi la chiave privata, generane una nuova coppia. Tutti dovranno riattivare le notifiche.

## Pubblicare

```bash
cd push
npx wrangler login                      # una volta, apre il browser
npx wrangler deploy
npx wrangler secret put VAPID_PRIVATE_KEY   # incolla il valore che trovi in .dev.vars
```

Il deploy stampa l'indirizzo del worker, ad esempio `https://hush-push.<nome>.workers.dev`.
Mettilo in `../config.js`, nel campo `pushConfig.server`.

## Provare in locale

```bash
cd push
npx wrangler dev --port 8787
```
