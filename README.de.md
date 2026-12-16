# Energie Dashboard: Solar, Batterie und Verbrauch auf einer Seite

Ich habe eine Solaranlage mit Batteriespeicher. Die Victron-App zeigt mir zwar
Daten, aber ich wollte alle Energieflüsse auf einer Seite sehen, im Browser,
auf jedem Gerät, zusammen mit dem Netzzähler und einer groben Zahl, was mir die
Batterie am Tag spart. Die Victron VRM Cloud und das Energy Dashboard von Home
Assistant haben nicht alle meine Datenquellen zusammengebracht. Also habe ich
mein eigenes gebaut.

Es ist ein kleiner Node.js-Server. Er liest Victron Venus OS und einen Shelly
Pro 3EM per MQTT, speichert einen Datensatz pro Tag in MongoDB und schickt die
Live-Werte per WebSocket an den Browser.

Projektseite: https://bastelix-lab.com/project/energie-dashboard
Bericht dazu: https://bastelix-lab.com/blog/energie-dashboard-solar-batterie

![Energiefluss-Übersicht](docs/dashboard-1.jpg)
![Tagesbilanz und Netzverbrauch](docs/dashboard-2.jpg)

## Was es zeigt

- Live-Leistung von Solar, Batterie, Haus und Netz, dazu ein einfaches
  Flussdiagramm
- Beide Akkus mit Spannung, Strom und Leistung, SOC aus Venus OS
- Jeden Solar-Laderegler mit PV-Spannung, Status und Tagesertrag
- Shelly Pro 3EM: Leistung, Spannung und Strom pro Phase, Gesamtwert und kWh
  pro Tag
- Tagesbilanz: Solarertrag, Verbrauch, Netzbezug, Überschuss, Batterie geladen
  und entladen, gesparter Betrag und Autarkie in Prozent
- Historie bis 365 Tage als Diagramm und CSV Export aller Tage

## Was hier drin liegt

| Datei | Inhalt |
|-------|--------|
| `server.js` | MQTT Clients, Energie-Integration, MongoDB, REST API und WebSocket |
| `public/index.html` | Das komplette Frontend in einer Datei (Chart.js für die Historie) |
| `.env.example` | Alle Adressen und Zugangsdaten, nach `.env` kopieren |
| `energie-dashboard.service` | systemd Unit als Beispiel |
| `CHANGELOG.md` | Änderungen seit v1.1.0 |

## Meine Anlage

Der Code ist genau für diese Anlage geschrieben. Andere Aufbauten brauchen
Änderungen in `server.js`, siehe "Einschränkungen".

- Victron Wechselrichter/Ladegerät am VE.Bus und ein GX-Gerät mit Venus OS
- 3 Victron Solar-Laderegler, zusammen 2480 Wp (8x 100 W, 2x 400 W, 2x 440 W)
- 2 LiFePO4 Akkus, 8s, je 280 Ah mit JK-BMS, zusammen 14,3 kWh
- Shelly Pro 3EM als Drei-Phasen-Zähler
- Ein MQTT Broker, an den der Shelly sendet
- Ein kleiner Homeserver (bei mir ein NUC) mit Node.js und MongoDB

## Aufbau

Gelötet wird hier nichts. Das Dashboard hört nur im Netzwerk mit:

```
Venus OS (MQTT auf dem GX-Gerät) ---+
                                    +--> server.js --> MongoDB (Tageswerte)
Shelly Pro 3EM --> MQTT Broker -----+        |
                                             +--> Browser (HTTP + WebSocket, Port 3006)
```

Der Shelly Pro 3EM sitzt im Verteilerkasten. Das ist Arbeit an Netzspannung
und gehört in die Hände einer Elektrofachkraft.

## Einrichtung

1. Venus OS: in den Einstellungen des GX-Geräts MQTT on LAN einschalten. Die
   VRM Portal-ID aus dem Menü VRM online portal notieren.
2. Shelly Pro 3EM: MQTT einschalten, auf den eigenen Broker zeigen lassen und
   als Topic-Prefix `shellypro3em` setzen. Der Server liest
   `shellypro3em/events/rpc` (`NotifyStatus` mit `em:0`) und
   `shellypro3em/online`.
3. Node.js (ab 20.6 für `--env-file`) und MongoDB installieren. Ohne
   erreichbare MongoDB beendet sich der Server beim Start.
4. Repo klonen und `npm install` ausführen.
5. `cp .env.example .env` und die eigenen Werte eintragen:
   - `VENUS_MQTT_URL` und `VENUS_PORTAL_ID` für das GX-Gerät
   - `SHELLY_MQTT_URL`, `SHELLY_MQTT_USER`, `SHELLY_MQTT_PASS` für den Broker
     des Shelly
   - `MONGO_URL`, `MONGO_DB`, `PORT`, falls die Vorgaben nicht passen
   - `BMS_WEB_URL` nur, wenn ein separates BMS Dashboard läuft. Die Buttons
     "BMS Dashboard" und "Details" verlinken dorthin
6. Start mit `node --env-file=.env server.js`, dann `http://<server>:3006`
   öffnen.
7. Optional: Benutzer und Pfade in `energie-dashboard.service` anpassen, nach
   `/etc/systemd/system/` kopieren und aktivieren. Die Unit lädt `.env` über
   `EnvironmentFile`.

Die `.env` steht in der `.gitignore`. Sie gehört nicht ins Repo.

## Einschränkungen

- Die Geräte-Instanzen aus Venus OS stehen fest in `server.js`: Solar-Laderegler
  288, 290 und 291, VE.Bus 290. Namen, Modulgrößen, Akkukapazität (2x 280 Ah
  bei 25,6 V) und der Strompreis (0,357 EUR/kWh) sind dort ebenfalls Konstanten.
- Vom Victron-System wird nur L1 gelesen. Die drei Phasen kommen vom Shelly.
- "Gespart" ist die Batterie-Entladung in kWh mal Strompreis. Das ist eine
  Schätzung, keine Abrechnung.
- "Überschuss" ist Solarleistung, die weder Haus noch Batterie abgenommen
  haben. Eine Einspeisemessung gibt es nicht.
- Der Tageswechsel passiert um Mitternacht UTC, nicht nach Ortszeit.
- Das Keepalive an Venus OS wird einmal beim Verbinden gesendet.
- Kein Login. Nur im eigenen Netz betreiben, den Port nicht ins Internet
  freigeben.
- Die Seite lädt Chart.js und die Schrift Inter von öffentlichen CDNs, der
  Browser braucht also Internet.
- Die Oberfläche ist deutsch. Tests gibt es keine.

## Sicherheit

Das hier ist reines Monitoring, es schaltet nichts. Die Hardware drumherum ist
nicht harmlos: Der Shelly Pro 3EM wird an Netzspannung im Verteilerkasten
verbaut, und eine LiFePO4 Bank mit 14,3 kWh liefert bei einem Kurzschluss sehr
hohe Ströme. Arbeiten an Netzspannung macht die Elektrofachkraft, Akkus
brauchen passende Sicherungen und ein BMS. Das Dashboard ist keine
Sicherheitseinrichtung.

## Lizenz

Private, nicht-kommerzielle Nutzung erlaubt (PolyForm Noncommercial 1.0.0,
siehe LICENSE.md). Kommerzielle Nutzung nur nach Absprache. Ohne Gewähr,
Nachbau auf eigenes Risiko.

Required Notice: Copyright (c) 2026 Mike Sobczinski (https://bastelix-lab.com)

Fertige Geräte oder Bausätze gibt es nicht. Individuelle Anpassungen über
Fiverr: https://www.fiverr.com/bastelixiot

Kontakt: info@bastelix-lab.com
