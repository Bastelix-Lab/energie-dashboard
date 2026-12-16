# Changelog

## v1.1.0 - 2026-03-27 - Shelly Pro 3EM & Batterie kWh

### Shelly Pro 3EM Integration
- Zweiter MQTT Client für Shelly-Broker
- Neue zuklappbare Sektion "Netzverbrauch (Shelly 3EM)"
- 3 Phasen-Kacheln (L1, L2, L3) mit Live-Leistung, Spannung, Strom
- L3 hervorgehoben als "Victron + Garten" (orange)
- Gesamt-Kachel mit Tagesverbrauch in kWh
- Online/Offline Status-Anzeige
- Tagesenergie-Tracking pro Phase in MongoDB
- CSV Export um Shelly-Daten erweitert (Gesamt + L1/L2/L3)

### Batterie kWh-Anzeige
- Batterie-Karte zeigt jetzt installierte Kapazität: "X.X / 14.3 kWh (2×280Ah)"
- Verbleibende kWh dynamisch berechnet aus SOC
- Konfiguration: 2× 280Ah, 25.6V Nennspannung (8s LiFePO4) = 14.3 kWh gesamt
