# Rezeptkasten

Rezepte nach Zutaten finden, gemeinsam die Woche planen, Einkaufsliste abhaken –
und neue Rezepte direkt in der App abfotografieren. Läuft als eigener Container
auf der NAS, erreichbar nur im Heimnetz oder per VPN.

## Funktionen

- **Rezepte:** Suche über Titel, Kategorie, Etiketten und Zutaten (mehrere Begriffe,
  Treffer nach Anzahl sortiert), Filter nach Kategorie, Etiketten, vegetarisch, ≤ 30 Min.
- **+ Rezept:** Foto(s) aufnehmen oder wählen → Claude liest das Rezept aus → prüfen →
  speichern. Mehrere Fotos auf einmal = Seiten desselben Rezepts. Ohne API-Schlüssel
  geht „Von Hand eintragen“.
- **Bearbeiten / Löschen** in der Rezeptansicht, inklusive optionalem Gericht-Foto
  (wird im Browser auf max. 800 px verkleinert).
- **Favoriten, Wochenplan, Einkaufsliste:** gemeinsam für alle Geräte. Änderungen von
  anderen Geräten erscheinen beim Zurückwechseln in die App, sonst spätestens nach 30 s.
- **Liste kopieren** für Bring! (dort über die Mehrfacheingabe einfügen).

## Aufbau

```
index.html            die komplette App (HTML+CSS+JS)
manifest.webmanifest  Homescreen-Icon/Name
icons/                App-Icons (Quelle: icons/icon.svg)
server/server.mjs     Node-Server (node:http, keine Abhängigkeiten)
seed/                 Erststart-Daten: recipes.json + img/
Dockerfile, docker-compose.yaml
```

Laufzeitdaten liegen im Volume `data/` (nie im Repo, nie im Image):

| Datei | Inhalt |
|---|---|
| `data/recipes.json` | Rezeptkatalog |
| `data/state.json` | Wochenplan, Favoriten, abgehakte Posten |
| `data/img/<id>.jpg` | Gericht-Fotos |
| `data/history/` | die letzten 30 Katalogstände vor jeder Änderung + ersetzte/gelöschte Fotos |

Beim allerersten Start (kein `data/recipes.json`) übernimmt der Server `seed/`.
Danach wird `seed/` nie wieder gelesen.

## Lokal starten (Mac)

```bash
node server/server.mjs                     # http://localhost:8095, Daten in ./data
ANTHROPIC_API_KEY=… node server/server.mjs  # mit Foto-Auslesen
```

`PORT`, `HOST` und `DATA_DIR` sind per Umgebungsvariable einstellbar.

## Betrieb auf der NAS

Ordner `/volume1/Docker/rezeptkasten/`, Port **8095**, App unter
`http://192.168.0.15:8095`. Alle `docker`- und `sudo`-Befehle laufen als Till.

### Erstinstallation

Auf dem Mac (rsync/scp scheitern an UGOS, daher Archiv über ssh). `git archive`
nimmt nur eingecheckte Dateien – keine Daten, keine macOS-Reste:

```bash
cd ~/Documents/GitHub/rezeptkasten
git archive --format=tar.gz HEAD | ssh dockeradmin@192.168.0.15 "cat > /tmp/rezeptkasten.tgz"
```

Auf der NAS:

```bash
sudo mkdir -p /volume1/Docker/rezeptkasten
sudo tar xzf /tmp/rezeptkasten.tgz -C /volume1/Docker/rezeptkasten
rm /tmp/rezeptkasten.tgz
sudo mkdir -p /volume1/Docker/rezeptkasten/data
# UGOS vererbt neuen Ordnern unter /volume1/Docker eine eigene ACL (erkennbar am „+“
# in ls -l), die nur admin/dockeradmin erlaubt. Der Container (uid 1000) bekäme sonst
# „EACCES … mkdir /app/data/img“. ACL entfernen, dann Rechte setzen:
sudo ugacltool del_all /volume1/Docker/rezeptkasten/data
sudo chmod 755 /volume1/Docker/rezeptkasten/data
sudo chown -R 1000:1000 /volume1/Docker/rezeptkasten/data
ls -ld /volume1/Docker/rezeptkasten/data   # erwartet: drwxr-xr-x OHNE „+“
cd /volume1/Docker/rezeptkasten && sudo docker compose up -d --build
sudo docker compose logs --tail 20
```

Erwartete Logzeile: `Rezeptkasten auf http://0.0.0.0:8095 · 72 Rezepte · … · KI: aus`.

### API-Schlüssel (Foto-Auslesen)

Der Schlüssel liegt **außerhalb** des App-Ordners, damit ein Update ihn nicht
löscht und das Backup ihn nicht mitsichert. Eigener Schlüssel nur für den
Rezeptkasten, mit Ausgabenlimit in der Anthropic-Konsole.

```bash
sudo install -d -m 700 /volume1/Docker/rezeptkasten-secrets
read -rs -p "API-Schlüssel: " KEY; echo
printf 'ANTHROPIC_API_KEY=%s\n' "$KEY" | sudo sh -c 'umask 077; cat > /volume1/Docker/rezeptkasten-secrets/rezeptkasten.env'
unset KEY
cd /volume1/Docker/rezeptkasten && sudo docker compose up -d
sudo docker compose exec rezeptkasten sh -c 'test -n "$ANTHROPIC_API_KEY" && echo gesetzt || echo FEHLT'
```

`up -d`, nicht `restart` – nur so liest Compose die Datei neu. Zum Prüfen **nicht**
`docker compose config` verwenden, das zeigt den Schlüssel im Klartext.
Abschalten: Datei löschen, `sudo docker compose up -d`.

Das Auslesen nutzt `claude-opus-5-5`. Die Fotos gehen dafür an Anthropic und
werden vom Server nicht gespeichert.

### Update (neue App-Version)

Nur den Code tauschen, `data/` bleibt unangetastet:

```bash
# Mac (vorher committen – übertragen wird der eingecheckte Stand)
git archive --format=tar.gz HEAD | ssh dockeradmin@192.168.0.15 "cat > /tmp/rezeptkasten.tgz"
# NAS
sudo tar xzf /tmp/rezeptkasten.tgz -C /volume1/Docker/rezeptkasten && rm /tmp/rezeptkasten.tgz
cd /volume1/Docker/rezeptkasten && sudo docker compose up -d --build
```

### Backup und Wiederherstellen

`/volume1/Docker/rezeptkasten/data` wird vom nächtlichen Restic-Lauf erfasst.
Einen versehentlich überschriebenen Katalog holt man aus `data/history/`:
gewünschte `recipes-<zeit>.json` nach `data/recipes.json` kopieren und den
Container neu starten (`sudo docker compose restart`).

## Fehlersuche

- **„Server nicht erreichbar“** am Handy: VPN an? Die App läuft nur im Heimnetz.
- **Container startet nicht, Log zeigt `EACCES … /app/data`:** UGOS-ACL auf `data/`
  (`+` in `ls -ld data`). Beheben wie in der Erstinstallation: `ugacltool del_all`,
  `chmod 755`, `chown -R 1000:1000`, dann `sudo docker compose restart`.
- **Speichern scheitert / Daten nach Neustart weg:** Rechte auf `data/`
  (`sudo chown -R 1000:1000 data`).
- **„KI nicht konfiguriert“:** Schlüsseldatei fehlt oder Container nach dem Anlegen
  nicht mit `up -d` neu erstellt.
- **„wurde inzwischen auf einem anderen Gerät geändert“:** jemand hat dasselbe
  Rezept parallel gespeichert. Formular schließen, Rezept neu öffnen, Änderung
  nochmal eintragen.
