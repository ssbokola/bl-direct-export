# BL Direct Export — Handoff technique

**Dernière mise à jour :** 17 septembre 2026
**Production :** https://bl-direct-export.vercel.app
**Dépôt :** https://github.com/ssbokola/bl-direct-export (branche `main`, auto-deploy Vercel, push direct sans PR)
**Dernier commit déployé :** `37132aa` — Corrige l'audit sécurité : une correspondance "déjà vue" doit être relue
**Base de données partagée :** Supabase, projet **BL FRANCE KEMET** (org "KEMET SERVICES", région `eu-central-1`) — tables `match_memory` et `bl_lines`, vues `supplier_reliability` et `latest_product_prices` (voir §5, §7, §9)

⚠️ Ce document remplace intégralement la version du 7 septembre — beaucoup a changé depuis : bon de commande/ruptures/fiabilité fournisseurs, distinction PA/PRT, prix partagé entre postes, et un correctif de sécurité important sur la mémoire "déjà vu" (§8-9). Si vous retrouvez une copie de l'ancienne version quelque part, jetez-la.

---

## 1. À quoi sert l'application

Un opérateur reçoit un bon de livraison (BL) d'un fournisseur français (Direct Export ou une officine partenaire), au format PDF natif ou scanné. L'application :

1. lit le PDF (extraction texte native, ou OCR si scanné) pour en tirer les lignes produit (CIP/EAN, désignation, quantité, prix € unitaire) ;
2. les rapproche ("matching") des produits déjà référencés dans Médiciel, à partir d'un export Excel du stock officine ;
3. optionnellement, rapproche aussi le **bon de commande** d'origine (déposé en 3ᵉ fichier) pour faire ressortir les **ruptures** — commandé mais pas (ou pas assez) livré ;
4. convertit les prix € en FCFA — **prix d'achat pur (PA)** et **prix de revient après frais (PRT)** distincts (taux + frais répartis au prorata de la valeur de chaque ligne) ;
5. calcule le prix de vente public (PRT × coefficient de marge, arrondi aux 5 F supérieurs) et alerte si ce PV s'écarte de plus de 10 % du PV déjà pratiqué en officine ;
6. génère un fichier XLSX prêt à être importé dans Médiciel, et écrit chaque ligne livrée dans une table partagée (`bl_lines`) qui alimente deux rapports consultables par toute l'équipe : **fiabilité fournisseurs** (qui livre le plus mal) et **dernier prix connu** (recherche produit depuis l'accueil, tous postes confondus).

Une même personne traite un BL en quelques minutes au lieu de ressaisir chaque ligne à la main dans Médiciel — et l'équipe accumule, sans effort supplémentaire, un historique de prix et de fiabilité fournisseurs partagé.

---

## 2. Stack

| Couche | Technologie |
| --- | --- |
| Front | React 19, Vite 8 (pas de framework serveur — SPA statique) |
| Style | CSS pur, variables custom (`src/theme.css`), thème sombre unique |
| PDF entrant (BL, bon de commande) | `pdfjs-dist` (extraction texte, position X/Y des items) |
| OCR (BL scanné) | `tesseract.js` + `fra.traineddata` local — pool de workers parallèle (§4.1) |
| Excel (base Médiciel, bon de commande, exports) | `xlsx` (SheetJS) |
| Export sortant Médiciel | `xlsx` + `jszip` — vrai XLSX 20 colonnes, pas un CSV |
| Export ruptures | `xlsx` (Excel) + `jspdf` (PDF, **importé dynamiquement** — voir §5, n'alourdit pas le bundle principal) |
| Mémoire partagée "déjà vu" + faits fournisseurs | Supabase (Postgres + API REST auto-générée), client `@supabase/supabase-js` |
| Hébergement | Vercel (build statique, déploiement auto sur push `main`) |
| Anti-pause Supabase | GitHub Actions planifié (§9) |

Pas de state manager global. Un seul hook, `useBlWorkspace.js`, porte tout l'état des étapes 2 à 5 (lignes, filtre, sélection, taux, frais, coefficient, overrides de prix) ; `App.jsx` ne porte que la navigation entre écrans et les données brutes de l'import.

---

## 3. Arborescence

```
bl-direct-export/
├── .env                            VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY — gitignored
├── .env.example                    gabarit à copier en .env
├── .github/workflows/
│   └── supabase-keepalive.yml      ping planifié anti-pause Supabase (§9)
├── supabase-setup.sql              table match_memory + policies RLS
├── supabase-setup-bl-lines.sql     table bl_lines + vue supplier_reliability
├── supabase-add-latest-prices.sql  colonne prix_revient_fcfa + vue latest_product_prices
├── supabase-harden-bl-lines.sql    contraintes CHECK de durcissement (§9)
├── supabase-setup-reclamations.sql tables reclamations + reclamation_events (append-only) + vue reclamations_suivi (§12, 15/12/2026)
├── supabase-reclamations-etape3.sql migration de l'étape 3 (événements deduit / mis_en_stock, 3 colonnes, vue à 27 colonnes) — idempotente, appliquée en production le 15/12/2026 (§12)
├── fra.traineddata                 modèle Tesseract français, pour l'OCR hors-ligne
├── src/
│   ├── App.jsx                     état racine : écran courant, données d'import brutes, historique, reset entre deux BL
│   ├── main.jsx                    point d'entrée React
│   ├── theme.css                   thème unique (sombre) : toutes les couleurs/rayons/polices de l'app en variables CSS
│   ├── index.css                   réinitialisations de base (scrollbar, focus, keyframes)
│   ├── blConstants.js              STATUS/FILTERS/GRID/formatteurs partagés par le plan de travail
│   ├── useBlWorkspace.js           tout l'état des étapes 2-5 (lignes, filtre, taux, frais, coefficient, prix, gate de revue) — un seul hook
│   ├── workspaceAdapters.js        buildWorkspaceLines() (import → lignes de travail, y compris les faits de rupture) et downloadExport() (lignes → XLSX)
│   ├── usePaletteShortcut.js / useAwayDetection.js / scrollToRow.js   petits hooks/utilitaires dédiés (Fast Refresh oblige)
│   ├── uxAdditions.jsx             StepHint, bannières (reprise après absence, appariements à accepter), palette ⌘K (bouton)
│   ├── components/
│   │   ├── HomeScreen.jsx          accueil : recherche "dernier prix connu" (§7), BL en cours, dépôt d'un nouveau BL, historique + comparaison
│   │   ├── ImportScreen.jsx        habillage minimal autour de Step1Import
│   │   ├── Step1Import.jsx         dépôt BL + base Médiciel + bon de commande (optionnel), relecture/correction des lignes lues, fournisseur éditable
│   │   ├── BlSession.jsx           porte useBlWorkspace() pour toute la session ; bascule interne accueil/plan de travail/export ; écrit bl_lines à l'export
│   │   ├── Workspace.jsx           SideRail (nav étapes 2-5), WorkHeader (dont le bloc téléchargement ruptures), DecisionPanel, RowSearch
│   │   ├── WorkTable.jsx           LE tableau unique qui porte les étapes 2 à 4 (colonnes PA/PRT/PV/Marge, signal de rupture inline)
│   │   ├── ExportScreen.jsx        étape 5 (plein écran, bloc téléchargement ruptures) + ArchiveScreen (BL clos, lecture seule)
│   │   ├── SupplierReliability.jsx écran "Fiabilité fournisseurs" — taux de rupture par fournisseur, trié du pire au meilleur (§5)
│   │   ├── Reclamations.jsx        écran "Réclamations fournisseur" — liste, création, relance WhatsApp/Excel, réglée/annuler (§12, 15/12/2026)
│   │   ├── ReclamationsAtDelivery.jsx  bandeau + panneau des réclamations DANS le plan de travail du BL : suggestions de rapprochement, cases « Régularisé » / « Reçu » (§12, étape 2)
│   │   ├── ReclamationsStock.jsx   fenêtre « Mettre en stock » (étape 3) : choix du produit Médiciel, prix proposés, fichier d'entrée en stock, enregistrement après l'import Médiciel (§12)
│   │   └── CommandPalette.jsx      palette de commandes ⌘K
│   └── utils/
│       ├── pdfParser.js            parseBLPdf() — BL "Direct Export", PDF natif + guessSupplierName() (best-effort)
│       ├── officineParser.js       parseOfficinePdf() — BL "Officine France", PDF natif ou scanné (→ ocrEngine.js)
│       ├── ocrEngine.js            wrapper tesseract.js — pool de workers parallèle par page, extraction fournisseur/n° BL par regex partagée
│       ├── orderParser.js          parseOrderFile() — bon de commande, 2 formats réels (§5)
│       ├── excelParser.js          parseMedicielExcel() — lit l'export stock Médiciel, deux formats supportés
│       ├── matching.js             autoMatch()/matchOrderToDelivery()/searchMediciel() — scoring CIP puis libellé
│       ├── csvGenerator.js         generateXlsxBlob() (export Médiciel) + generateRuptureXlsxBlob() + downloadBlob() générique
│       ├── ruptureExport.js        buildRuptureList(), export Excel/PDF des ruptures (§5)
│       ├── supplierStats.js        writeBlFacts() — écriture best-effort de bl_lines à l'export (§5, §9)
│       ├── priceHistory.js         searchLatestPrices() — recherche partagée "dernier prix connu" (§7)
│       ├── settings.js             taux/coefficient persistés (localStorage) + mémoire "déjà vu" (§8)
│       ├── history.js              historique local des BL traités (localStorage — PAS partagé, voir §4.4)
│       └── supabaseClient.js       client Supabase, `null` si VITE_SUPABASE_* absentes
```

---

## 4. Parcours

### 4.1 Import (`Step1Import.jsx`)

Trois cartes de dépôt :

| Fichier | Rôle | Parseur |
| --- | --- | --- |
| **BL fournisseur — PDF** (ou **photos**, source Officine France) | Le bon de livraison lui-même | `pdfParser.js` (Direct Export, natif) ou `officineParser.js` (Officine France : PDF natif, PDF scanné → OCR, ou une/plusieurs **photos** → OCR, `parseOfficineImages`) |
| **Base Médiciel — XLSX** | Export du stock officine, pour le matching | `excelParser.js`, deux formats supportés (en-têtes détectés automatiquement) |
| **Bon de commande — optionnel** | Le document envoyé au fournisseur *avant* ce BL | `orderParser.js` (§5) — sans lui, aucune ligne n'a `hasOrderDoc`, comportement inchangé |

OCR (source Officine France scannée) : `ocrEngine.js` traite les pages **en parallèle** (pool de jusqu'à 3 workers, borné par le nombre de pages et les cœurs CPU disponibles) — un scan de 4 pages qui prenait plusieurs minutes en séquentiel tourne maintenant en ~1-2 min. La détection du nom de fournisseur et du n° de BL utilise une regex partagée (`PHARMACY_NAME_RE`/`PHARMACY_NAME_ALL_RE`, `ocrEngine.js`) qui s'arrête à un mot-clé connu (BON/FACTURE/LIVRAISON/PAGE/…) plutôt que d'avaler toute la ligne — corrigé le 09/09/2026 après qu'un scan multi-pages avec un en-tête répété par page produisait un fournisseur illisible (§12).

**BL photographié (18/11/2026)** — source Officine France uniquement : la carte BL accepte un PDF **ou** 1 à 8 photos JPEG/PNG/WebP, une par page, sélectionnées d'un coup (pas de mélange PDF + photos ; HEIC refusé avec un message explicite). Même OCR que le PDF scanné (`ocrCanvasPages`, pool de workers) précédé d'une préparation de l'image (`ocrEngine.js` : `prepareImageCanvas` → agrandissement à ~4 800 px de côté long, plafonné à 16 Mpx, + niveaux de gris, étirement du contraste, masque flou — mesuré sur 2 vraies photos 899×1599 : lues brutes 36 lignes/55, préparées 55/55 ; la netteté compte : sans elle 54/55). Les pages sont remises dans l'ordre de leur « Page : N » imprimé (`orderPagesByNumber`) ; deux photos de la même page sont refusées (elles doubleraient les lignes). Contrairement à un scan, une photo n'a pas de coches de stylo mais a plus de chiffres mal lus : `parseOcrProductLine` recoupe donc chaque ligne (quantité × prix unitaire = total au centime ; le prix brut sert de 2ᵉ avis **uniquement si %Rem = 0**, une quantité déduite > 99 est gardée mais signalée, un prix de 4 décimales sans virgule se lit ÷ 10 000) — tout ce qui ne tombe pas juste est `A VERIFIER`. Le CIP est contrôlé par sa clé EAN-13 (`verifyCip` : un « 2400… » lu pour « 3400… » est réparé si la clé le confirme, sinon `cipUnverified`, affiché « ? » et **jamais mémorisé** dans `match_memory`). Le « Total Net HT » imprimé est lu (`extractPrintedTotalHt`) et pré-remplit le contrôle du total du BL ; le n° de facture lu est modifiable. Voir §12 et §13.

**Fournisseur** : pour une source Direct Export, le champ est **éditable** — pré-rempli une fois par une devinette best-effort (`guessSupplierName`, `pdfParser.js`) si trouvée, jamais bloquant si vide. Pour Officine France, le nom est détecté par OCR (même regex partagée que ci-dessus).

**Lignes lues sur le BL** — tableau # / Désignation / CIP / Cmd / **Qté livrée** / **PU €** / Total € / Signalement, avec Qté livrée et PU € éditables (corrige une lecture OCR erronée avant que matching et prix ne s'appuient dessus).

**Contrôle · total du BL** — compare la somme des lignes lues au total de facture. Pour un BL lu par OCR, le champ est pré-rempli avec le « Total Net HT » imprimé quand il a été lu (libellé « lu sur le BL », modifiable) ; sinon il reste à saisir à la main. Écart « sévère » au-delà de 0,05 € (`TOTAL_TOLERANCE_EUR`, `Step1Import.jsx` — en dessous : arrondis par ligne et ligne « PRR » de 0,01 € que l'OCR ne reprend pas).

### 4.2 Plan de travail (`BlSession.jsx` + `Workspace.jsx` + `WorkTable.jsx`, étapes 2-4)

**Un seul tableau** (`WorkTable`) porte les trois étapes. Colonnes de prix : **PA FCFA** (prix d'achat pur, `eur × taux`) et **PRT FCFA** (prix de revient, `PA + frais répartis`) **distinctes** depuis le 07/09/2026 — auparavant conflées sous un seul champ. PV et marge se basent sur le **PRT** (coût complet), jamais le PA seul.

**Étape 2 — Matching.** `autoMatch()` (`matching.js`) rapproche chaque ligne du BL d'un produit Médiciel :
- **`auto`** : correspondance haute confiance (score ≥ 60 %) ;
- **`seen`** : déjà matché à la main lors d'un BL précédent (mémoire "déjà vu" partagée, §8) ;
- **`manual`/`validated`** : matché ou confirmé à la main dans cette session ;
- **`warning`** : correspondance approximative — boutons *Confirmer* et *Modifier* distincts ;
- **`error`** : aucune correspondance — bloque la suite tant que la ligne n'est pas traitée.

⚠️ **`auto` et `seen` doivent tous les deux passer par le geste explicite "Accepter les X appariements"** avant de pouvoir avancer à l'étape 3 (`ws.autoCount`/`ws.acceptAuto()` dans `useBlWorkspace.js` comptent et valident les deux statuts ensemble). Jusqu'au 17/09/2026, seul `auto` était gaté ainsi — une correspondance `seen` (mémoire partagée, en écriture ouverte sans authentification) filait automatiquement vers l'export sans qu'aucun humain ne la regarde. Corrigé suite à un audit de sécurité (§9) ; voir aussi §8.

Si un bon de commande a été déposé, une ligne livrée en quantité insuffisante par rapport au commandé se signale directement sous la ligne (`Rupture — X commandés, Y livrés`, en rouge), et le bloc téléchargement ruptures (§5) apparaît dans l'en-tête dès que toutes les lignes sont tranchées.

Panneau de décision (`DecisionPanel`) présentant une ligne "en attente" à la fois, navigation clavier ↑↓/↵. Le registre reste entièrement cliquable même avec ce panneau ouvert.

**Étape 3 — Conversion.** Taux EUR→FCFA + frais par poste, répartis au prorata de la valeur de chaque ligne. **Total PA** et **Total PRT** affichés distinctement.

**Étape 4 — Validation.** PV = PRT × coefficient, arrondi aux 5 F supérieurs, surchargeable ligne par ligne. PV actuel Médiciel affiché en clair (`vs X F`) avec écart en %.

Le montant du BL en euros s'affiche en continu dans l'en-tête à chaque étape.

### 4.3 Export (`ExportScreen.jsx`)

Génère le XLSX Médiciel (`csvGenerator.js`) : PA exporté = **PRT** (coût complet, comportement inchangé depuis avant la distinction PA/PRT — Médiciel attend un coût complet, pas le PA seul). Récapitulatif : Fournisseur, N° commande, Montant BL, **Total PA**, **Total PRT**, Total vente, Marge globale.

Si des ruptures existent (bon de commande déposé), un bloc **"Produits en rupture sur ce BL"** propose un téléchargement Excel ou PDF — désignation + quantité manquante, **sans prix**, pour relancer le fournisseur ou repasser commande ailleurs (§5).

À la fin de l'export (`onFinish`), `writeBlFacts()` écrit une ligne par produit livré dans `bl_lines` (best-effort, §5/§9).

### 4.4 Accueil / archive (`HomeScreen.jsx`)

**Dernier prix connu** (§7, nouveau 17/09/2026) : recherche produit partagée entre postes, tout en haut de l'écran.

**BL en cours** / **historique** : ⚠️ l'historique "BL traités" (`utils/history.js`) est **local à ce poste** (`localStorage`), volontairement — un historique partagé mélangerait les BL de plusieurs postes sans qu'on sache lequel a réellement produit quel export. Ne pas confondre avec `bl_lines` (§5), qui lui est bien partagé mais ne garde qu'un fait par produit livré, pas le récapitulatif par BL.

### 4.5 Remise à zéro entre deux BL

Inchangé : `sessionId` incrémenté + `<BlSession key={sessionId}>` force un remontage complet de `useBlWorkspace`.

---

## 5. Bon de commande, ruptures, fiabilité fournisseurs

*Ajouté le 07/09/2026.*

**Import** (`orderParser.js`) — deux formats réels rencontrés en pratique :
- Export PDF natif Médiciel (colonnes à positions fixes, "Identifiant produit" = le vrai code Médiciel — le plus fiable pour le rapprochement) ;
- Copie Excel simplifiée envoyée au fournisseur (juste "Produit" + "Qté comdée", pas de code produit).

**Rapprochement** (`matching.js`, `matchOrderToDelivery`) — code Médiciel exact d'abord, libellé flou en repli (réutilise les mêmes helpers privés que `autoMatch`).

**Faits de rupture** (`workspaceAdapters.js`, `applyRuptureFacts`) — une ligne du BL gagne `qtyCommandee`/`enRupture`/`hasOrderDoc` selon le rapprochement. ⚠️ Ne capture que les lignes **partiellement** en rupture (le produit existe sur le BL, en quantité insuffisante). Une ligne du bon de commande **totalement absente** du BL (rien livré du tout) n'a aucune ligne de travail à laquelle s'attacher — c'est pourquoi l'export de ruptures (`ruptureExport.js`, `buildRuptureList`) refait un second passage avec `matchOrderToDelivery` directement contre `orderLines` pour retrouver ces lignes "purement absentes", généralement la majorité des ruptures en pratique.

**Fiabilité fournisseurs** (`SupplierReliability.jsx`, table `bl_lines`, vue `supplier_reliability`) — à la fin de chaque export, `writeBlFacts()` (`supplierStats.js`) écrit une ligne par produit livré (best-effort, silencieux en cas d'échec — voir §9) dans `bl_lines`, table append-only partagée. La vue `supplier_reliability` calcule le taux de rupture par fournisseur, **uniquement sur les lignes couvertes par un bon de commande** (`has_order_doc`) — sinon un fournisseur jamais suivi par BC afficherait à tort 0 %.

**Export des ruptures** (`ruptureExport.js`) — bouton Excel/PDF disponible dès la fin du Matching et sur l'écran Export. Désignation + quantité manquante uniquement, sans prix. Le PDF utilise `jsPDF`, importé **dynamiquement** (`await import('jspdf')`) pour ne pas alourdir le bundle principal d'un chunk (`html2canvas`, inutilisé ici) qui ne sert qu'à cette action occasionnelle.

---

## 6. PA vs PRT

*Distinction introduite le 07/09/2026 — avant ça, un seul champ `pa` conflait les deux.*

- **PA (prix d'achat)** — `eur × taux`, le prix payé au fournisseur, sans rien d'autre.
- **PRT (prix de revient)** — `PA + fraisUnit` (part des frais de la conversion, répartie au prorata de la valeur de chaque ligne). C'est le **coût complet réel** d'un produit une fois arrivé en officine.

PV et marge se basent sur le PRT — vendre à `PA × coefficient` ignorerait le coût de transit/commissionnaire. Le fichier Médiciel exporté utilise aussi le PRT comme "prix de cession" (comportement historique préservé). Les deux totaux (Total PA / Total PRT) restent visibles séparément partout (Conversion, Validation, Export) car un besoin métier différent — combien a-t-on payé au fournisseur, vs combien ça coûte vraiment — peut vouloir l'un ou l'autre.

---

## 7. Dernier prix connu (accueil)

*Ajouté le 17/09/2026.*

Recherche produit par nom, directement sur l'écran d'accueil (pas besoin de rouvrir un BL) — répond à "à quel prix a-t-on acheté ce produit la dernière fois, n'importe quel poste". Alimentée par la même table `bl_lines` que la fiabilité fournisseurs (§5).

`priceHistory.js` (`searchLatestPrices`) interroge la vue `latest_product_prices` (`supabase-add-latest-prices.sql`) — une ligne par `code_mediciel`, la plus récente (`distinct on ... order by created_at desc`). `HomeScreen.jsx` (composant `PriceLookup`) affiche désignation, dernier PA, dernier PRT, fournisseur et date, avec une recherche débattue à 300 ms.

⚠️ `bl_lines` n'écrivait auparavant que le PA pur (`prix_achat_fcfa`) — la colonne `prix_revient_fcfa` a dû être ajoutée (`supabase-add-latest-prices.sql`) et `BlSession.jsx`/`buildBlFacts()` mis à jour pour l'écrire aussi. Les lignes écrites **avant** cette migration n'ont donc pas de PRT connu (`null`) dans l'historique.

---

## 8. Mémoire partagée "déjà vu" (Supabase)

**Architecture** (`src/utils/settings.js` + `supabaseClient.js`), inchangée depuis le 06/09/2026 :

- `localStorage` reste le cache local rapide, lu de façon synchrone.
- `syncMatchMemory()` — une fois par session, récupère toute la table et fusionne dans le cache local. Dégrade silencieusement au cache local si Supabase est injoignable (`.catch(() => loadMatchMemory())`) — ne bloque jamais le matching.
- `rememberMatch()` écrit dans le cache local **et** envoie un `upsert` Supabase en arrière-plan (best-effort, silencieux en cas d'échec).
- Sans `VITE_SUPABASE_*`, tout retombe sur le comportement 100 % local.

**Table** (`supabase-setup.sql`) : `match_memory (cip text primary key, code text, produit text, updated_at timestamptz)`, RLS activée, policies `anon` read/insert/update — **pas d'authentification**, outil d'équipe partagé.

⚠️ **Conséquence de sécurité, corrigée le 17/09/2026** (voir §9) : cette écriture ouverte signifie que n'importe qui avec la clé publique de l'app peut réécrire l'association CIP → produit d'une entrée existante. Jusqu'au 17/09, un hit `match_memory` (statut `seen`) était traité comme définitivement confirmé et filait vers l'export sans qu'un humain ne le revoie. Ce n'est plus le cas : `seen` doit maintenant passer par le même geste de validation groupée que `auto` (§4.2). La faille d'écriture elle-même (n'importe qui peut modifier la table) **reste ouverte** — c'est le chemin de contournement de la revue humaine qui a été fermé, pas l'écriture anonyme elle-même (qui demanderait une vraie authentification pour être fermée, jugé disproportionné vu l'usage actuel).

---

## 9. Sécurité

*Audit mené le 17/09/2026 (revue multi-agents sur l'ensemble du code, pas seulement un diff), trois failles confirmées.*

Le constat de fond : **Supabase EST le backend** de cette app (pas de serveur séparé), donc les policies RLS sont toute la frontière d'autorisation — et la clé publique (`sb_publishable_...`) intégrée au bundle déployé n'est, par nature, pas un secret. N'importe qui peut appeler l'API REST Supabase directement, sans passer par l'appli React.

| Faille | Sévérité | État |
| --- | --- | --- |
| `match_memory` : écriture anonyme illimitée, un hit `seen` filait vers l'export sans revue humaine | HIGH | **Corrigé** (§8) — le contournement de revue est fermé ; l'écriture ouverte en elle-même reste (accepté, voir ci-dessous) |
| `bl_lines` : insertion anonyme illimitée, peut fausser fiabilité fournisseurs / dernier prix connu | MEDIUM | **Mitigé partiellement** — `supabase-harden-bl-lines.sql` ajoute des contraintes CHECK (prix/quantités négatifs refusés, champs texte vides refusés) : bloque l'abus le plus grossier, mais **n'empêche pas** un attaquant déterminé d'insérer des valeurs plausibles |
| `match_memory` : un BL habilement rédigé (bon CIP, mauvais libellé) peut faire confirmer par un humain une mauvaise association, empoisonnant la mémoire d'équipe | MEDIUM | **Mitigé** par le même correctif que la ligne HIGH — une entrée `seen` issue d'un tel empoisonnement doit maintenant repasser par la validation groupée |

**Pourquoi ne pas tout corriger (vraie authentification) ?** Décision délibérée, pas un oubli : l'usage réel de l'app est ~1-2 fois par mois par une petite équipe interne, ce qui rend le risque réel faible. Ajouter une authentification complète serait un changement d'architecture non-trivial, disproportionné à ce stade. Si l'usage change (plus de monde, données plus sensibles), c'est le premier chantier à rouvrir.

---

## 10. Infrastructure — pause automatique Supabase

*Découvert et corrigé le 17/09/2026.*

Le plan gratuit Supabase met le projet en pause après ~7 jours d'inactivité — et vu l'usage réel de l'app (1-2×/mois), le projet **serait presque systématiquement en pause à l'ouverture** sans intervention. Réactiver depuis le dashboard ("Resume project") prend plusieurs minutes.

**`​.github/workflows/supabase-keepalive.yml`** — ping planifié toutes les 3 jours (`cron: '0 6 */3 * *'`, + `workflow_dispatch` pour un déclenchement manuel), une requête REST minuscule (`select id from bl_lines limit 1`) avec la clé publique — compte comme activité, empêche la pause. Gratuit, ne touche jamais à l'appli elle-même.

**Si la pause survient quand même** (ex. le ping échoue, ou avant sa mise en place) :
- Le flux principal (import → export XLSX) **continue de fonctionner** — `syncMatchMemory()` dégrade silencieusement vers le cache local (§8).
- "Fiabilité fournisseurs" et "Dernier prix connu" affichent une **erreur visible**.
- ⚠️ `writeBlFacts()` (écriture `bl_lines` à l'export) est un **fire-and-forget total** (`.then(() => {}, () => {})`) — si Supabase est injoignable à ce moment précis, les faits de ce BL (ruptures, prix pour l'historique) sont **perdus silencieusement, sans erreur, sans retry**. Le fichier XLSX Médiciel, lui, est bien téléchargé.

---

## 11. Configuration

### Variables d'environnement

| Variable | Où | Rôle |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | `.env` local + Vercel (type **Config**) | URL du projet Supabase |
| `VITE_SUPABASE_ANON_KEY` | `.env` local + Vercel (type **Config**) | Clé publishable (`sb_publishable_...`) — publique par design (§9) |

⚠️ Sur Vercel, ces deux variables doivent être en type "Config", pas "Secret" — le préfixe `VITE_` les intègre au bundle envoyé au navigateur (voulu, SPA sans backend).

### Si le projet Supabase est un jour recréé

Rejouer, **dans cet ordre**, dans le SQL Editor Supabase :
1. `supabase-setup.sql` (table `match_memory`)
2. `supabase-setup-bl-lines.sql` (table `bl_lines`, vue `supplier_reliability`)
3. `supabase-add-latest-prices.sql` (colonne `prix_revient_fcfa`, vue `latest_product_prices`)
4. `supabase-harden-bl-lines.sql` (contraintes CHECK)
5. `supabase-setup-reclamations.sql` (tables `reclamations` et `reclamation_events`, vue `reclamations_suivi`) — contient déjà l'état final des étapes 1 à 3 (ne pas rejouer ensuite `supabase-reclamations-etape3.sql`)

Puis mettre à jour `.env` local **et** les variables Vercel, **et** l'URL/clé codées en dur dans `.github/workflows/supabase-keepalive.yml`.

### Scripts

```bash
npm run dev      # serveur de dev Vite, port 5174 (voir .claude/launch.json)
npm run build    # build statique -> dist/
npm run lint     # ESLint
```

### Déploiement

Push sur `main` → Vercel build + déploie automatiquement. Compter ~1 minute.

---

## 12. Historique des refontes et corrections

### 06/09/2026 — Revue de code post-refonte + mémoire partagée + test réel

Voir versions précédentes de ce document pour le détail (refonte du plan de travail en un seul écran, ajout de la mémoire Supabase).

### 06-07/09/2026 — Intégration de deux paquets de maquettes

Plan de travail à un seul écran (rail latéral, palette ⌘K), taux banque qui démarre vide, frais par poste, bannières d'acceptation en bloc / reprise après absence.

### 07/09/2026 — Corrections ponctuelles + refonte visuelle complète

Deux boutons Confirmer/Modifier sur les lignes "À vérifier", PV actuel réaffiché en clair, filtre qui ne reste plus bloqué sur une catégorie vidée, quantité/prix éditables à l'import, montant du BL en euros affiché en continu. Thème sombre "Industry" appliqué en intégralité, Tailwind retiré.

### 07/09/2026 — PA/PRT + bon de commande/ruptures/fiabilité fournisseurs (`a22386a`)

Distinction PA/PRT (§6). Import du bon de commande, calcul des ruptures, écran "Fiabilité fournisseurs", table `bl_lines` (§5). Fournisseur réel saisissable pour les BL Direct Export. Correctif au passage : la colonne "N° commande" du XLSX exporté contenait en fait le n° de BL.

### 09/09/2026 — Fournisseur/N° BL illisible sur les scans multi-pages (`6085189`)

Un BL scanné de 4 pages avec un en-tête répété par page produisait un nom de fournisseur illisible ("PHARMACIE DE LA POSTE PHARMACIE DE LA POSTE… BON DE LIVRAISON… Page Page Page"). Cause double : le regroupement de lignes de texte par position Y ignorait le numéro de page (fusionnait les en-têtes de pages différentes), et la regex de détection du nom ne s'arrêtait pas avant d'avaler le texte voisin. Trouvé en testant le bon de commande contre un vrai BL de 4 pages — cassait aussi le regroupement de `supplier_reliability`.

### 11/09/2026 — OCR parallélisé + export de la liste de ruptures (`620fba5`, `5e035b7`)

OCR traité page par page en parallèle (pool de workers) plutôt que strictement en séquence — un scan de 4 pages passe de plusieurs minutes à ~1-2 min. Ajout du téléchargement Excel/PDF de la liste de ruptures (§5), disponible dès la fin du Matching et sur l'écran Export.

### 17/09/2026 — Dernier prix connu, ping Supabase, audit sécurité (`40658c9`, `f8423ac`, `37132aa`)

Recherche "dernier prix connu" partagée sur l'accueil (§7). Découverte que le projet Supabase se met en pause entre deux usages réels de l'app, et ping automatique GitHub Actions pour l'empêcher (§10). Audit de sécurité multi-agents : trois failles trouvées, la plus grave (revue humaine contournable sur la mémoire "déjà vu") corrigée, les deux autres mitigées partiellement (§9).

### 28-30/09/2026 — Rattrapage : multi-BL, bandeau Supabase, confiance des ruptures, chargement allégé (`ef7afdc`, `5493f63`, `769b61e`)

- **Plusieurs BL pour une même livraison** (`ef7afdc`) : `blDocuments` (un document par BL, `blDocument.js`), un seul compteur `idx` sur toutes les lignes, `blDocId` par ligne ; `applyRuptureFacts` tourne **une seule fois** sur les lignes combinées ; `buildBlFacts` résout `bl_reference` par ligne (jamais une chaîne jointe : `supplier_reliability` fait `count(distinct bl_reference)`) ; un fichier XLSX d'export par BL. Même commit : bouton « Accepter les appariements » aussi en bas de l'écran Matching, tri alphabétique du Matching → Validation (les `lines` ne sont jamais triées ni renumérotées, seul le dérivé `visible` l'est ; la colonne `#` garde la numérotation papier).
- **Visibilité Supabase** (`5493f63`) : `supabaseHealth.js` + `useSupabaseHealth.js` (requête `head` sur `bl_lines`, délai 7 s) → bandeau « Service partagé indisponible » (`uxAdditions.jsx`), états dédiés dans « Dernier prix connu » et « Fiabilité fournisseurs » ; le cœur de la conversion fonctionne sans Supabase. **Confiance des ruptures** : `matchOrderToDelivery` renvoie `matchStatus` (auto ≥ 0,65 ; à vérifier ≥ 0,40 ou DCI ≥ 0,30) → pastille « À vérifier » + colonne « Confiance » dans les exports de ruptures. **Chargement allégé** : pdfjs, tesseract, xlsx, jszip, jspdf importés à la demande (`await import()`).
- **3ᵉ format d'export Médiciel** (`769b61e`) : en-têtes composés (« CODE 1 », « DESIGNATION PRODUIT »), détection de la ligne d'en-têtes par sous-chaîne (`excelParser.js`).

### 18/11/2026 — Bon de commande « Produits » + BL photographiés (`8260f67` puis ce lot)

- `orderParser.js` accepte l'en-tête « Produits » (pluriel) : la copie Excel réellement envoyée au fournisseur (« COMMANDE FRANCE jj-mm-aa.xlsx », sans bloc N°/Date) était rejetée (« Colonnes du bon de commande non reconnues »).
- **Lecture des BL à partir de photos** (§4.1). Revue adversariale (4 relecteurs + vérificateurs) : corrigés avant livraison — brut utilisé comme 2ᵉ avis sur des lignes remisées (désormais seulement si %Rem = 0), quantités × 100 silencieuses (> 99 maintenant signalées), désignations tronquées (le jeton Qté reste en fin de texte pour protéger le dernier mot, comme avant), entiers de 7 chiffres pris à tort pour des prix, un scan long qui écrasait un BL ajouté entre-temps (`updateImportData` accepte une fonction), état périmé d'une carte au changement de source (clé `source-id`). Non-régression vérifiée sur un vrai BL scanné de 45 lignes : tableau identique octet pour octet avant/après.
- Nom du fournisseur : la regex partagée sautait les retours à la ligne et happait l'initiale de la ligne suivante (« PHARMACIE DE CHAMPEAUX\nM ») — coupé au premier retour à la ligne dans `extractOcrHeaderInfo`.
- Le dossier `.git` local (synchronisé par Dropbox) avait été retrouvé en retard sur GitHub ; toujours `git fetch` + comparer avant de commiter ici.

### 30/11/2026 — Prix unitaires en euros à 4 décimales

Les prix unitaires gardent 4 décimales à la lecture (les deux parseurs PDF arrondissaient à 3 ; l'OCR gardait déjà 4), s'affichent à 4 (`fmtEurUnit`, `blConstants.js` — Matching, décisions, lignes exclues, import) et se saisissent à 4 (`step="0.0001"` : à 0,01 le navigateur refusait l'ajout manuel d'un « 5,1234 »). Les **montants** (total de ligne, Montant BL) restent au centime, et l'export Médiciel reste en FCFA arrondis au franc. Direct Export imprime 2 décimales, Officine France 4. Non-régression vérifiée : sortie du parseur Direct Export identique sur 3 vraies factures.

### 30/11/2026 — Direct Export : lecture du tableau par colonnes ; dosages dans l'appariement (`538e4c1` puis ce lot)

- **Défaut corrigé** : l'ancienne lecture ignorait en silence des lignes livrées (12 sur 68 sur les factures 2261188, 2261189, 2261948), lisait Ozempic « 1 × 2,00 » au lieu de « 2 × 114,00 », comptait une ligne non livrée et doublait 6 lignes de la 2261949. Causes : un mot d'en-tête de la page 1 à la même hauteur qu'une ligne (filtre sans numéro de page), `(N°` coupé en fin de ligne qui effaçait quantités et prix, codes à 7 ou 14 chiffres refusés.
- **`parseProductTable`** (`pdfParser.js`) rattache chaque valeur à sa colonne par sa position (en-têtes `Livré`, `Prix U.`…), découpe les feuilles à deux tableaux (2018), écarte la copie sans total réimprimée en bas de page, signale `A VERIFIER` toute ligne où qté × PU ≠ total. L'ancien repérage par CIP ne sert plus qu'en repli (aucun en-tête de tableau). La « Valeur marchandises » imprimée (`extractGoodsValue`) pré-remplit le contrôle du total à l'import. **Référence de test** : sur 7 vraies factures (2018 et 2026) la somme des lignes lues égale la valeur imprimée ; une relecture à la main des 120 lignes concorde.
- **Appariement** (`matching.js`) : un candidat Médiciel dont le dosage ou le volume contredit le BL (même unité, aucune valeur commune) recule au classement et ne peut plus être « Auto ». Sur 201 libellés réels, mêmes nombres d'auto / à vérifier / sans correspondance, 6 mauvais dosages ou volumes corrigés. Seconde passe après vérification sur la base complète : l'unité écrite une fois vaut pour toute l'association (« 80/12,5MG »), pour les masses l'un des deux libellés doit contenir toutes les valeurs de l'autre, « 1 000MG » et « 12MG5 » sont lus ; mesuré sur des libellés dérivés de la base, aucun bon « auto » de l'ancienne version n'est perdu (associations, milliers). Limite connue : « 125MG/5ML » face à un flacon d'un autre volume passe en « À vérifier » (sens prudent) ; un candidat sans aucune unité écrite n'est jamais jugé contradictoire.
- Piste ouverte (non traitée) : le rapprochement BC ↔ BL (`matchOrderToDelivery`) peut associer deux produits sur les seuls mots de conditionnement, et n'a pas la garde de dosage.

### 02/12/2026 — « Estimer une commande »

Nouvel écran (bouton sur l'accueil, `OrderEstimate.jsx`, écran `estimate` d'`App.jsx`) : la chargée de commande dépose son bon de commande (Excel ou PDF, `orderParser.js`), l'appli en estime le **prix d'achat** d'après la **moyenne des 3 derniers achats en euros** de chaque produit (`orderEstimate.js`), × la quantité, converti au **taux saisi à l'écran** (pré-rempli par `loadTaux()`, non réécrit dans les réglages) ; frais estimés facultatifs en % (0 par défaut) ; export Excel (`generateEstimateXlsxBlob`, `csvGenerator.js`). Lecture seule : rien n'est écrit dans Supabase.
- **Source** : `bl_lines` lu en entier par pages de 1 000 (`fetchPurchaseHistory`, `priceHistory.js` ; tri `created_at` puis `id`, sinon la pagination saute des lignes car un BL entier partage le même `created_at`). Un même BL enregistré deux fois ne compte que pour UN achat (lignes moyennées par BL et par produit).
- **Appariement** : code Médiciel ou libellé **identique** (les BC Excel portent les noms Médiciel). Volontairement pas de libellé « proche » : sur un prix il rapprochait des conditionnements différents (ALDACTAZINE B/20 pris pour B/30). Un produit jamais acheté via l'appli apparaît « sans historique » et n'entre pas dans le total (« total partiel » affiché avec le taux de couverture).
- **Vérifié** sur le vrai BC de 113 lignes et l'historique réel : 48 lignes chiffrées, 945,40 € — identique à un calcul indépendant en SQL.
- **Limites** : l'historique ne contient que ce qui est passé par l'appli (92 produits au 02/12/2026, 2 BL exploitables : la couverture croît à chaque BL exporté) ; le prix moyen est un prix passé, sans correction des variations de prix fournisseur ; le BL « 46 » était enregistré deux fois dans `bl_lines` (84 lignes pour 42 produits, deux copies strictement identiques) : la première copie a été supprimée le 02/12/2026 (42 lignes restantes, aucune information perdue). Nettoyé le même jour : le BL de référence « No » (9/09/2026, première lecture du BL 46 avec une référence et un fournisseur illisibles, 42 lignes identiques à celles du 46 mais sans prix de revient) a été supprimé, et le fournisseur « PHARMACIE DE CHAMPEAUX\nM » corrigé en « PHARMACIE DE CHAMPEAUX » sur les 55 lignes du BL 260016393 — `bl_lines` compte désormais 97 lignes, 2 fournisseurs, 1 BL chacun, toujours 92 produits avec prix.
- **BC du 1er décembre 2026** (« bon de COMMANDE FRANCE 1 DECEMBRE.xlsx ») : en-têtes « PRODUITS » / « QUANTITE » (le mot seul, sans « comdée »). `orderParser.js` les refusait (« Colonnes non reconnues ») ; `EXCEL_QTY_HEADER` accepte maintenant « Qté » / « Quantité » seuls, avec ou sans accent. Lu : 34 lignes, 110 unités. Estimation au taux 686 : 5 lignes chiffrées sur 34 (15 %), 67,10 € ≈ 46 031 F, total très partiel (historique trop mince). Contrôles : BC du 19/11 → 16/122 lignes, BC du 05/11 → 48/113.
- **Historique complété le 02/12/2026** (à la demande du propriétaire) : 6 anciennes factures Champeaux (scans du dossier « commandes france », client PHARMACIE ST CLEMENT en juillet-août, Grande Mosquée d'Adjamé / Bd Carde en septembre) ajoutées à `bl_lines` par INSERT SQL direct (pas via l'appli) : 260010382 (08/07, 51 lignes), 260011520 (01/08, 26), 260012521 (02/09, 33), 260012559 (03/09, 1), 260013480 (19/09, 42), 260013667 (23/09, 8) = **161 lignes** ; `bl_lines` passe à 258 lignes, 8 BL, 174 produits. Lecture : 2 lecteurs indépendants par facture, arbitrage des écarts, totaux imprimés (quantité totale et Total Net HT) retrouvés sur les 6 ; rattachement au code Médiciel relu par 2 relecteurs + arbitre (code Médiciel = CIP7 en priorité ; la mémoire de correspondance contenait des erreurs : Bactrim suspension → cp adulte, Normacol enfant → adulte, Aldactone 50 B/30 → B/20, Phosphalugel, Gavisconell). Conventions des lignes ajoutées : `created_at` = date de la facture (12 h UTC), `supplier_source` 'officine-france', **`taux_change` 656** (celui du BL 46) et `prix_achat_fcfa` = euros × 656 (les colonnes sont NOT NULL ; taux réel de l'époque inconnu), `prix_revient_fcfa`/`prix_vente_fcfa` NULL, pas de BC (`has_order_doc` false). Non insérées : lignes PRR (frais), Titanoreine crème 40 g, Amox/acide clav. CRT sachets, Euphon sirop 150 ml, Mounjaro 2,5 mg (aucun produit Médiciel identique). Trois lignes de 260010382 (Avaxim ×3, Ozempic ×2, Pneumovax ×4) portent un « NL » manuscrit sans coche (probablement non livré) : gardées avec la quantité facturée, le prix restant celui de la facture. Effet sur le BC du 1er décembre : 13 lignes chiffrées sur 34 (38 %) au lieu de 5, 194,83 € ≈ 133 656 F au taux 686 ; Valium et Exacyl chiffrés. Anomalies déjà présentes, non corrigées : dans 260016393 la ligne Tanganil injectable (CIP 3400932722594) est rangée sous le code 3384573 (TANGANIL PRO cp) et, dans le BL 46, la Ventoline 2,5 mg boîte sous le code « détail » 808494D.
- **Précision mesurée** (facture Champeaux 260017611 du 28/11, produits déjà connus par CIP : 14 lignes sur 43, 47 unités) : estimé 279,57 € contre réel 300,56 €, soit −7,0 % (médiane des écarts par produit 0 % ; 4 produits en hausse de 4 à 23 % depuis septembre, les autres identiques au centime). Piste non implémentée pour la couverture : le **prix d'achat Médiciel** (base du 01/06, FCFA) est à −7,2 % du vrai prix d'achat hors frais sur 46 lignes du BL du 17/11 (mais −25,6 % du prix de revient) ; il pourrait compléter les lignes « sans historique », au prix d'un appariement par libellé avec la base Médiciel.
- **Corrections et facture du 28/11 ajoutées le 02/12/2026** (INSERT/UPDATE SQL direct) : (1) deux lignes déjà enregistrées avaient un mauvais code Médiciel et sont corrigées — id 169 (BL 260016393, Tanganil amp. inj. 5 ml : `3384573` « TANGANIL PRO 500MG CP B/30 » → `3272259` « TANGANIL AMP INJ 5ML B/5 ») et id 126 (BL 46, Ventoline 2,5 mg unidoses : `808494D` « VENTOLINE 2,5MG DET INH » → `3532074` « VENTOLINE 2,5MG INH UNID B/60 ») ; prix inchangés. (2) Facture Champeaux **260017611 du 28/11/2026** (document « reconstitué le 30/11 à partir de photos de l'original », l'original fait foi ; client Rond-Point CHU Chu Chu) : 46 lignes lues, Σ Mt HT net = 881,28 € et ventilation par taux de TVA retrouvées au centime ; quantité totale 114 retrouvée en excluant la ligne « PROMOTION PHYSIODOSE » (−1). **33 lignes / 87 unités / 550,26 € HT insérées** (`created_at` 28/11 12 h UTC, `taux_change` **686** comme le BL 260016393 du même mois — et non 656 —, `prix_revient` NULL, `qty_commandee` NULL, `has_order_doc` false). Non insérées (13 lignes, 331,02 €) : PRR, promotion Physiodose, ligne sans désignation lisible à 50,00 €, Physiodose 5 ml ×40 (Médiciel : ×30 et ×15), Atacand 8 mg et 16 mg « BT30 » (Médiciel : B/28, autre CIP), Eplérénone Sandoz (Médiciel : Teva), Gel-Larmes Unidoses 30 (Médiciel : tube 10 g), Keal 1 g (Médiciel : « ULCAR(KEAL) », CIP différent), Mounjaro et Tetravac (absents de la base Médiciel). Rattachements non strictement CIP7 mais retenus : Haldol Decanoas B/1 → `HALDOLDEC`, ODM 5 → `ODMCOL`, Alphagan 0,2 % 5 ml → `ALPHAGANCY` (seul produit de ce nom dans la base). `bl_lines` : 291 lignes, 9 BL, 181 produits. Cette facture avait servi de test de précision (−7 %) avant d'être ajoutée : elle ne peut plus servir de test à l'aveugle. L'estimation du BC du 1er décembre ne change pas (13 lignes sur 34, 194,83 €) : aucun produit de ce BC n'est dans cette facture. Constaté, non modifié : la ligne « SPASFON LYOC 160MG CP SOLUBLE B/5 » du BL 260016393 (id 166) porte le même prix (2,3996 €) que le Lyoc 80 mg B/10 — à vérifier sur la facture papier ; la mémoire de correspondance (`match_memory`) garde ses erreurs (Bactrim, Normacol enfant, Aldactone 50, Phosphalugel, Gavisconell, Ventoline 3400935320742 → `808494D`).

### 15/12/2026 — « Réclamations fournisseur » (étapes 1, 2 et 3)

**Besoin** (propriétaire = intermédiaire entre la chargée de réclamation et le fournisseur France ; canal = WhatsApp) : suivre les erreurs des livraisons France et savoir si le fournisseur a VRAIMENT régularisé. Deux types seulement : **facturé non livré** (sur la facture, pas reçu) et **livré non facturé** (reçu, pas sur la facture) ; une **confusion** de produit = deux lignes liées (`groupe_confusion`). Promesses du fournisseur : le manquant sur la prochaine livraison ; le livré non facturé sur la prochaine facture. Décisions du propriétaire : délais **30 j** (à relancer) puis **60 j** (à trancher) ; passé 60 j, facturé non livré = **déduction par la pharmacie au règlement de la facture suivante**, livré non facturé = **mise en stock au dernier prix d'achat et de vente connus** (l'appli propose, le propriétaire valide).

**Étape 1 (livrée)** : bouton « Réclamations → » sur l'accueil (`Reclamations.jsx`, écran `reclamations` d'`App.jsx`) : tuiles de synthèse, liste filtrable (état, fournisseur), création (facturé non livré avec choix de la ligne du BL connu ou saisie libre ; livré non facturé avec recherche produit ; confusion = 2 lignes), « Réglée… » / « Toujours ouverte » / « Annuler » (définitifs), **relance** : message WhatsApp prêt à coller (`buildWhatsappMessage`, sans prix), lien `wa.me`, Excel (`generateReclamationsXlsxBlob`, sans prix, avec la note libre), « marquer relancées ». Les réclamations « à vérifier » (anciennes, reprises) ne partent pas dans une relance tant qu'elles ne sont pas confirmées. Le nom du fournisseur est comparé sans tenir compte de la casse, des accents ni des espaces multiples.
**Étape 2 (livrée, 15/12/2026)** : quand le BL/la facture d'un fournisseur est ouvert dans le plan de travail (étapes 2 à 4, jamais à l'export), un **bandeau** annonce les réclamations actives de ce fournisseur (silencieux si aucune, ou si Supabase est absent/injoignable) ; il ouvre un **panneau par-dessus la session** (`ReclamationsAtDelivery.jsx`, hook `useDeliveryClaims.js`) — jamais de navigation hors session (changer d'écran dans `App.jsx` démonterait le BL en cours). Panneau : (a) **livrés non facturés** : « figurent-ils sur cette facture ? » avec rapprochement **exact** (`suggestMatches` : code Médiciel, CIP ou libellé strictement identique, jamais flou ; la facture d'origine de la réclamation est écartée) et case « Régularisé » pré-cochée seulement si rapprochement complet par code/CIP, ligne validée (statut `validated`/`manual`, pas une proposition `auto`/`warning`/`seen`), référence de BL lue, pas de bon de commande qui explique les unités ; (b) **facturés non livrés** : case « Reçu en totalité » jamais pré-cochée ; si le produit réapparaît sur cette facture → **avertissement de double facturation** (ne conclut rien). Un rapprochement partiel n'a pas de case (la réclamation reste ouverte, à traiter dans Réclamations). Deux réclamations du même produit ne se partagent pas les mêmes unités (la plus ancienne d'abord). Écriture = un événement `regle` par réclamation cochée (`buildRegleEvent` → `addEvent`), **seulement après « Enregistrer » puis « Oui, enregistrer »**, jamais à l'export. Tests : 182 (`npm test`).
**Étape 3 (livrée, 15/12/2026)** — alertes, déduction, mise en stock. Décisions du propriétaire : à 30 j on relance, à 60 j on tranche ; passé 60 j un **facturé non livré** est **déduit par le propriétaire lui-même au règlement de la facture suivante** (quantité × prix unitaire HT facturé, en euros) ; un **livré non facturé** est **mis en stock au dernier prix d'achat et au dernier prix de vente connus** (l'appli propose, il valide ; produit jamais acheté → on ne peut pas le mettre en stock tant qu'il n'existe pas dans Médiciel). Seules les réclamations **confirmées** (statut `ouverte`) sont proposées à la déduction ou à la mise en stock ; les anciennes (`a_verifier`) se confirment d'abord, **en bloc** (« Confirmer les anciennes… », un seul insert d'événements `confirme`).
- **Alertes** (`alertState` / `alertsSummary` dans `reclamations.js`) : `a_verifier` (à confirmer d'abord) · `recente` · `a_relancer` (≥ 30 j et jamais relancée depuis le jour 30) · `relancee` · `a_trancher` (≥ 60 j). Jours **calendaires** (pas de piège d'heure d'été). Visibles : pastille sur le bouton « Réclamations → » de l'accueil (`useClaimsAlert.js`, silencieuse si Supabase est absent/injoignable), tuiles et bandeau « À faire » de l'écran Réclamations (qui utilisent `alertsSummary` SEUL : `summarize().aRelancer` de l'étape 1 a un autre sens, relancer + trancher), bandeau du plan de travail. Filtres : Actives · À faire · Terminées (réglées + déduites + mises en stock) · Annulées · Toutes.
- **Déduction** : dans le panneau du plan de travail (`ReclamationsAtDelivery.jsx`), bloc « À déduire au règlement de cette facture » : montant € HT par ligne (prix de la facture, ou prix à saisir si inconnu — c'est le cas des 7 lignes La Poste), total € et équivalent FCFA au taux courant, case « Je déduis » **jamais pré-cochée**, exclusion mutuelle avec « Reçu » (une ligne ne peut pas être à la fois reçue et déduite), Excel INTERNE avec prix pour la comptable (`generateDeductionXlsxBlob`). Écriture = un événement `deduit` par ligne (n° de la facture sur laquelle on déduit, `montant_eur`), après confirmation « C'est définitif ». Aussi possible depuis la carte de la réclamation (écran Réclamations) : « Déduit sur la facture… ».
- **Mise en stock** (`ReclamationsStock.jsx`, composant `StockEntryPanel`, ouvert depuis l'écran Réclamations ou depuis le panneau du BL) : catalogue Médiciel de la session (ou fichier d'export Médiciel chargé dans la fenêtre, il reste dans le navigateur) ; produit présélectionné seulement si le code ou le libellé est STRICTEMENT identique (`matchCatalogue`), sinon recherche et choix à la main ; PA = `prixAchatHT` du catalogue (à défaut dernier PRT/PA de `latest_product_prices`), PV = `prixVenteTTC` ; **parcours en 2 temps** : (1) télécharger le fichier Excel au format Médiciel existant (`MISE-EN-STOCK-<fournisseur>-<RECL…>.xlsx`), **sans aucune écriture** ; (2) après l'import dans Médiciel, « J'ai importé le fichier : enregistrer » → un événement `mis_en_stock` par ligne (référence du fichier, PA, PV). Référence du fichier = `RECL` + AAMMJJ + heure hhmm (+ lettre B, C… si plusieurs fichiers le même jour sur le même appareil), 15 caractères — **à valider au premier import dans Médiciel** (longueur et doublons du N° de facture acceptés par Médiciel non vérifiés).
- **Base** : `supabase-reclamations-etape3.sql` (appliquée en production le 15/12/2026, essai préalable annulé puis application ; contrôle : 15 `a_verifier` + 2 `reglee` inchangés, vue à 27 colonnes, journal à 11 colonnes) : 3 colonnes nullables sur `reclamation_events` (`montant_eur`, `prix_achat_fcfa`, `prix_vente_fcfa`, bornes 0 à 100 000 000 ; chaque montant seulement avec son événement), événements `deduit` et `mis_en_stock` acceptés, statuts `deduite` et `mise_en_stock` (priorité `annulee` > `reglee` > `deduite` > `mise_en_stock` > `a_verifier` > `ouverte` ; non actifs), 7 colonnes ajoutées à la FIN de la vue (`date_deduit`, `bl_deduit`, `montant_deduit_eur`, `date_mise_en_stock`, `ref_mise_en_stock`, `pa_mise_en_stock_fcfa`, `pv_mise_en_stock_fcfa` = valeur du dernier événement concerné). Rétro-compatible (l'ancien front marche après la migration). Si la migration manque (base recréée…), le nouveau front détecte l'absence des colonnes et désactive les actions concernées avec un message clair.
- **Limites connues, à garder en tête** : (a) toutes les décisions sont **définitives** (pas d'événement « rouvrir » : seul « Annuler » existe) — d'où les confirmations ; (b) la base accepte `deduit` sans montant et `mis_en_stock` sans prix, seul le code JS l'impose (risque accepté, §9 : écriture anonyme) ; (c) **à demander à la comptable** : dans Médiciel, l'import du fichier d'entrée en stock se comporte comme un BL et peut créer une dette fournisseur pour des marchandises que le fournisseur n'a pas facturées — à vérifier avant le premier usage réel ; (d) le plan de travail du BL déborde à 375 px (préexistant) ; (e) tests : 398 (`npm test`), essais navigateur sur base simulée (jamais d'écriture de test en production) ; la première vraie saisie fera foi.
**Reste à faire (hors étape 3)** : rien de planifié ; pistes : événement « rouvrir », reprise du suivi de la réclamation d'une facture à l'autre (lien automatique entre une déduction et le règlement réel), alerte par WhatsApp/e-mail (aujourd'hui, l'alerte n'est visible que dans l'appli).

**Base de données** (`supabase-setup-reclamations.sql`, appliqué en production le 15/12/2026) : `reclamations` (une ligne par réclamation) + `reclamation_events` (journal : `relance`, `confirme`, `regle`, `annule`) + vue `reclamations_suivi` (`security_invoker`) qui calcule le `statut` (`annulee` > `reglee` > `a_verifier` > `ouverte`). **Append-only** comme `bl_lines` : droits update/delete retirés, jamais de modification, l'état = le dernier mot du journal. Même niveau de sécurité que `bl_lines` (pas d'authentification, §9) : n'importe qui avec la clé publique peut ajouter des lignes (CHECK : quantité > 0, longueurs, types).

**Code** : `reclamations.js` (logique pure : statuts, âge, urgence, synthèse, message WhatsApp, validation), `reclamationsApi.js` (Supabase : lecture paginée, création, confusion en un seul insert, événements), tests `node:test` (`npm test`, 98 tests, faux client Supabase : aucune écriture en base). Sous Node 24/Windows, `node --test src/utils/` échoue : utiliser `npm test`.

**Reprise du 15/12/2026** (INSERT SQL direct, `origine = 'reprise'`) : les 3 fichiers de réclamation du dossier « commandes france » (`speciale france/01_LIVRAISONS/…`) = **17 lignes** : La Poste 21/10/2025 (7 facturés non livrés), Toko 21/10/2025 (6 livrés non facturés), Champeaux 18/11/2026 (Chibroxine ×2 et Atacand 8 mg ×2 livrés non facturés ; Alepsal : confusion lue comme « facturé 50 mg, reçu 15 mg », à confirmer). Statut « à vérifier », sauf Chibroxine et Atacand 8 mg **réglés** (retrouvés sur la facture 260017611 du 28/11). **À signaler** : Alepsal 50 mg ×2 figure sur les DEUX factures (260016393 et 260017611) : vérifier s'il a été reçu le 28/11 (alors facturé deux fois, 2 × 2,145 € à déduire) ; l'Alepsal 15 mg reçu n'est pas facturé. Les fichiers « rupture » du dossier ne sont pas des réclamations (non repris).

**Non vérifié en réel** : aucune écriture n'a été faite en production depuis l'interface pour la tester (refus du test avec une ligne jetable) ; le parcours d'écriture (insertion avec la clé publique) n'a été éprouvé que contre un faux client en navigateur et via les contraintes (insertions SQL de la reprise). La première vraie saisie fera foi. Lecture (vue, liste, relance) vérifiée en navigateur sur les vraies données. Même réserve pour l'étape 2 : essayée en navigateur avec Supabase simulé (requêtes interceptées, aucune écriture réelle) sur un PDF de facture fabriqué, pas sur la vraie facture Champeaux scannée ; si le nom de fournisseur lu par l'OCR diffère de celui des réclamations, le bandeau reste muet (sauf nom proche). Étape 3 : même réserve (aucune écriture d'essai en production) ; la migration a été éprouvée sur un Postgres jetable (PGlite) puis testée en transaction annulée sur la vraie base avant application.

### Ne rien perdre, ne rien sortir à 0 F (17/12/2026)

- **Abandonner un BL se confirme** (`ConfirmDialog`), par tous les chemins ; fermer ou recharger la page avertit dès qu'un BL est lu ; « ← Accueil » garde l'import tel quel. Consulter un BL archivé depuis l'accueil d'une session ne démonte plus la session.
- **Une étape ne s'ouvre que si l'état du moment le permet** (`etapeAccessible`, `utils/blGuards.js`) : boutons, rail, ruban et palette suivent la même règle.
- **Export** : un prix à 0 F bloque tant que la case n'est pas cochée ; « Traiter un autre BL » demande confirmation s'il reste un fichier non téléchargé ou modifié depuis son téléchargement.
- **Champs nombre** (`NumberField`) : « 1.6 » tapé au point donnait 6.
- **Piège** : l'écran d'import est remonté en gardant ses données. Tout ce qui doit survivre va dans `importData` (documents), pas dans l'état d'un composant ; les identifiants de BL viennent de `nextDocumentId`, jamais d'un compteur local.
- **Lignes « À vérifier » (18/12/2026, décision du titulaire)** : une ligne dont le produit est seulement proposé reste « à traiter » (`compterLignes`) tant qu'elle n'est pas confirmée, remplacée ou exclue ; la Conversion et la suite restent fermées. Avant, une proposition douteuse (un vaccin proposé sous le nom d'un autre produit) partait à l'export sans que personne l'ait regardée. Conséquence : la progression de l'accueil (« lignes traitées ») ne compte plus ces lignes.
- **Pas fait** : sur un navigateur réglé en anglais, « 1,6 » donne 16 ; un 0 F exporté en cochant la case devient le « dernier prix connu » du produit.

---

## 13. Limitations connues

- **Direct Export : désignation sur 2-3 lignes coupée à la première** (comme avant) ; le contrôle du total reste le filet : écart non nul = ligne manquée ou mal lue.
- **`Etablissement` codé en dur à `'YOP'`** dans `csvGenerator.js` — l'app ne gère qu'une seule officine pour l'instant.
- **Pas d'authentification** — `match_memory` et `bl_lines` acceptent l'écriture de quiconque possède la clé publique. Accepté pour un outil d'équipe interne à faible usage (§9) ; premier chantier à rouvrir si ça change.
- **`writeBlFacts()` best-effort silencieux** — un export terminé pendant que Supabase est injoignable (pause, coupure réseau) perd ses faits de rupture/prix sans aucune alerte (§10). Pas de file d'attente locale de retry aujourd'hui.
- **Supabase free tier** — se met en pause après ~7 jours d'inactivité ; mitigé par le ping automatique (§10) mais pas éliminé (si le ping échoue ou est désactivé, la pause revient).
- **Historique "BL traités" non partagé** — local à chaque poste (`localStorage`), volontairement (§4.4). Ne pas confondre avec `bl_lines`, qui lui est partagé.
- **`orderParser.js` limité à deux formats réels de bon de commande** — un troisième format nécessiterait son propre adaptateur (§5).
- **Score de confiance OCR par ligne inexistant** — le "Signalement" à l'import se limite à ce qui est calculable sans ça (livraison partielle, drapeau `A VERIFIER` du parseur : une ligne dont quantité × prix ≠ total au centime près).
- **Photos de BL : pas de garantie à 100 %** — mesuré sur 2 photos réduites (899×1599) : 55 lignes sur 55 mais, selon le réglage d'agrandissement, 0 à ~5 lignes avec un chiffre faux (toutes signalées) et 6 à 12 CIP sur 55 de clé invalide (jamais mémorisés). Le n° de facture lu est le champ le plus fragile (corrigeable à l'import). Une photo de téléphone en pleine taille doit faire mieux, non mesuré. Pas de HEIC, pas de correction de perspective (seule l'inclinaison est compensée), pas de vote entre plusieurs agrandissements (piste si les photos réelles s'avèrent trop bruitées).
- **Une quantité > 99 lue sans jeton Qté confirmant** est gardée mais toujours signalée `A VERIFIER` (choix volontaire : une quantité 100 fois trop grande par total à virgule perdue est plus grave qu'un faux signalement).
- **Thème sombre uniquement**, pas de variante claire.
- **Pas de tests automatisés.**
- **Pas de PR/branches** — tout le développement se fait par push direct sur `main`, déployé automatiquement.
