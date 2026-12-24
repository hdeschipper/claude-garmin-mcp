# claude-garmin-mcp: Nederlandse handleiding

Koppel je Garmin gratis aan Claude, alleen via officiële API's: analyseer je training en herstel, en zet trainingen direct op je horloge.

Het draait op je eigen Cloudflare-account, zonder abonnement, en je Garmin-wachtwoord deel je met niemand.

**English:** [README.md](README.md)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hdeschipper/claude-garmin-mcp)
[![claude-garmin-mcp MCP server](https://glama.ai/mcp/servers/hdeschipper/claude-garmin-mcp/badges/score.svg)](https://glama.ai/mcp/servers/hdeschipper/claude-garmin-mcp)

![Claude analyseert een duurloop, bekijkt het herstel en plant een training (voorbeelddata)](docs/demo.png)

## Wat kan Claude ermee?

- Je loopjes in detail bekijken: tempo, hartslag, zones, kilometertijden, cadans en hoe je hartslag oploopt tijdens een duurloop
- Je beste prestaties per afstand en je hartslagcurve bijhouden, en je omslagpunt schatten
- Je herstel volgen: slaap, HRV, rusthartslag, en (optioneel) stress en Body Battery
- Trainingen plannen, aanpassen en verwijderen; ze verschijnen vanzelf op je horloge
- Je hartslagzones controleren en bijstellen (Claude vraagt eerst toestemming)

## Hoe werkt het?

Je horloge synct naar Garmin Connect. Daarvandaan gaat je data naar **intervals.icu**, een gratis trainingsplatform met een officiële Garmin-koppeling. Deze server haalt de data daar op en geeft hem aan Claude. Trainingen gaan dezelfde weg terug naar je horloge.

Stress en Body Battery krijgt intervals.icu niet binnen. Die haalt de server optioneel rechtstreeks bij Garmin op, via Garmins officiële Personal API.

Iedereen installeert een eigen kopie op een eigen Cloudflare-account. Je sleutels staan alleen daar. Niemand anders, ook de maker van deze repo niet, kan bij je data.

## Wat heb je nodig?

Reken op een half uur. Je maakt een paar gratis accounts aan en kopieert drie of vier codes.

1. **Een Garmin-horloge** dat synct met de Garmin Connect-app.
2. **Een gratis account op [intervals.icu](https://intervals.icu).**
   - Koppel Garmin via **Settings**.
   - Zet **Upload planned workouts** aan. Zonder dit vinkje komen trainingen nooit op je horloge.
   - Bij de eerste koppeling haalt intervals.icu je geschiedenis op. Dat kan even duren.
3. **Je intervals.icu API-key en athlete id.** Je vindt ze onder **Settings > Developer Settings**. Het athlete id ziet eruit als `i123456`.
4. **Een gratis [Cloudflare-account](https://dash.cloudflare.com/sign-up)** en een **gratis GitHub-account**.
5. **Een Claude-abonnement** waarmee je eigen connectors kunt toevoegen.
6. **Optioneel: een Garmin Personal API-key**, voor stress en Body Battery. Maak die aan op [connect.garmin.com/app/settings/personalApiToken](https://connect.garmin.com/app/settings/personalApiToken).

## Installeren

### Stap 1: deployen

1. Klik op **Deploy to Cloudflare** hierboven en log in bij Cloudflare en GitHub. Cloudflare maakt een kopie van deze repo in jouw GitHub-account en zet alles klaar.
2. Vul de vier geheimen in:

   | Geheim | Wat vul je in |
   | --- | --- |
   | `INTERVALS_API_KEY` | Je intervals.icu API-key |
   | `INTERVALS_ATHLETE_ID` | Je athlete id, bijvoorbeeld `i123456` |
   | `MCP_PASSWORD` | Een lang wachtwoord dat je zelf verzint. Je typt het één keer bij het koppelen van Claude. Laat een wachtwoordmanager er een maken. |
   | `GARMIN_PERSONAL_API_KEY` | Je Garmin Personal API-key, of alleen een streepje `-` als je die niet gebruikt |

3. Klik op **Deploy**. Je krijgt een adres zoals `https://garmin-claude-mcp.<jouw-naam>.workers.dev`.

Later een geheim toevoegen of wijzigen? Cloudflare-dashboard > **Workers & Pages** > je worker > **Settings > Variables and Secrets**.

### Stap 2: Claude koppelen

Ga in Claude naar **Instellingen > Connectors > Eigen connector toevoegen**:

- **Naam:** bijvoorbeeld `Garmin`
- **URL:** je worker-adres **met `/mcp` erachter**, bijvoorbeeld `https://garmin-claude-mcp.<jouw-naam>.workers.dev/mcp`
- De OAuth-velden laat je leeg.

Je krijgt een wachtwoordscherm: vul je `MCP_PASSWORD` in. Werkt het in de browser, dan werkt het ook in de Claude-app op je telefoon.

**Let op `/mcp`.** Zonder dat stukje lukt het inloggen wel, maar daarna krijg je "Couldn't connect to the server". Verwijder de connector dan en voeg hem opnieuw toe met het juiste adres.

### Stap 3: proberen

```
Haal mijn wellnessdata van de afgelopen 7 dagen en mijn activiteiten van de
afgelopen 14 dagen op. Ontwerp op basis van mijn herstel, trainingsbelasting en
recente loopjes één training voor morgen. Leg je redenering uit voordat je hem
aanmaakt.
```

## Wat je ermee bouwt in Claude

De connector geeft Claude je data, en Claude doet de rest. Twee voorbeelden, allebei gemaakt in een gewoon Claude-gesprek:

![Trainingsdashboard gemaakt in Claude met deze connector (voorbeelddata)](docs/dashboard.png)

**Een trainingsdashboard**

```
Maak een dashboard voor mijn 10 km-schema: kilometers per week inclusief de
geplande weken, tijd per zone over de afgelopen 4 weken, mijn drempelhartslag
en mijn Body Battery van vandaag. Laat het bijwerken met mijn Garmin-data.
```

<img src="docs/widget.png" alt="Widget op het beginscherm, gemaakt in Claude met deze connector (voorbeelddata)" width="320">

**Een widget op je telefoon**

```
Maak een widget voor mijn telefoon met mijn Body Battery, de kilometers van
deze week tegenover het schema, en mijn volgende training.
```

Dashboards en widgets zijn functies van Claude; wat beschikbaar is, hangt af van je Claude-abonnement en de app die je gebruikt.

## Goed om te weten

- **Vertraging.** Van horloge naar Garmin Connect duurt meestal een minuut, van Garmin Connect naar intervals.icu een paar minuten. Claude leest altijd live.
- **Zones.** Trainingen gebruiken hartslagzones. Laat Claude na een drempeltest je zones bijstellen, zodat ze bij jou passen.
- **Veiligheid.** Zet in Claude bij de connector de schrijfacties (`createWorkout`, `updateWorkout`, `deleteEvent`, `updateSportSettings`) op **Vraag vóór gebruik**.

## Kosten

Voor eigen gebruik € 0 per maand. Het gratis Cloudflare-abonnement dekt 100.000 verzoeken per dag, het gratis account van intervals.icu bevat de Garmin-koppeling, en de Garmin Personal API is gratis.

## Problemen oplossen

| Probleem | Oplossing |
| --- | --- |
| "Couldn't connect to the server" na het inloggen | `/mcp` ontbreekt in het adres. Verwijder de connector en voeg hem opnieuw toe. |
| `intervals.icu 401` | API-key of athlete id klopt niet. Controleer ze en pas de geheimen aan in Cloudflare. |
| Trainingen komen niet op je horloge | Zet **Upload planned workouts** aan in intervals.icu en sync je horloge. |
| `GARMIN_PERSONAL_API_KEY is not set` | Je hebt de Garmin-key overgeslagen. Maak er een aan en zet hem als geheim in Cloudflare. |
| Wachtwoordscherm blijft "Wrong password" geven | Controleer `MCP_PASSWORD` in Cloudflare; hoofdletters tellen mee. |

Een overzicht van alle tools staat in de [Engelse README](README.md#tools).

## Ondersteuning

Dit is een persoonlijk project, gedeeld zoals het is. Vragen en verbeteringen zijn welkom via GitHub, maar support is niet gegarandeerd. Niet verbonden aan Garmin, intervals.icu, Cloudflare of Anthropic.
