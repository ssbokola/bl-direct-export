// Tests de la logique pure des réclamations : `node --test src/utils/reclamations.test.js`
// (ou `npm test`). Données fictives uniquement, aucun accès réseau.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import process from 'node:process'
import * as XLSX from 'xlsx'
import {
  DELAI_DECISION_JOURS,
  DELAI_RELANCE_JOURS,
  STATUT_LABELS,
  TYPE_HINTS,
  TYPE_LABELS,
  activeClaimsForSupplier,
  buildClaimRow,
  buildConfusionRows,
  buildEventRows,
  buildRegleEvent,
  MSG_CONFUSION_IDENTIQUE,
  buildWhatsappMessage,
  canonicalSupplierName,
  claimsForRelance,
  cleanSupplierName,
  daysSince,
  dedupeBlLines,
  dedupeProducts,
  dedupeRecentBls,
  findDuplicateClaims,
  formatDateFr,
  groupBySupplier,
  isActive,
  montantEur,
  newUuid,
  normalizeClaimInput,
  otherSuppliersWithActiveClaims,
  preselectSuggestion,
  sameProduct,
  suggestMatches,
  summarize,
  supplierKey,
  urgency,
  validateClaimInput,
  whatsappUrl,
} from './reclamations.js'
import { generateReclamationsXlsxBlob } from './csvGenerator.js'

// « Aujourd'hui » figé : 15 décembre 2026, en milieu de journée (heure locale).
const TODAY = new Date(2026, 11, 15, 12, 0, 0)

// 'YYYY-MM-DD' d'il y a `n` jours par rapport à TODAY (calcul en UTC, donc
// sans effet de l'heure d'été).
function iso(joursAvant) {
  const t = new Date(Date.UTC(2026, 11, 15) - joursAvant * 86400000)
  return t.toISOString().slice(0, 10)
}

let seq = 0
function claim(over = {}) {
  seq += 1
  return {
    id: seq,
    supplier_name: 'Champeaux',
    bl_reference: 'F-1001',
    type: 'facture_non_livre',
    groupe_confusion: null,
    code_mediciel: null,
    cip: null,
    designation: 'DOLIPRANE 1000 MG CPR B/8',
    quantite: 2,
    prix_eur: 1.5,
    date_constat: iso(5),
    saisi_par: 'Awa',
    note: null,
    origine: 'appli',
    nb_relances: 0,
    derniere_relance: null,
    statut: 'ouverte',
    ...over,
  }
}

describe('constantes', () => {
  test('libellés et délais du contrat', () => {
    assert.deepEqual(TYPE_LABELS, { facture_non_livre: 'Facturé non livré', livre_non_facture: 'Livré non facturé' })
    assert.deepEqual(TYPE_HINTS, {
      facture_non_livre: 'Sur la facture, mais pas reçu',
      livre_non_facture: 'Reçu, mais pas sur la facture',
    })
    assert.deepEqual(STATUT_LABELS, { ouverte: 'Ouverte', a_verifier: 'À vérifier', reglee: 'Réglée', annulee: 'Annulée' })
    assert.equal(DELAI_RELANCE_JOURS, 30)
    assert.equal(DELAI_DECISION_JOURS, 60)
  })
})

describe('daysSince', () => {
  test('date seule', () => {
    assert.equal(daysSince('2026-12-01', TODAY), 14)
    assert.equal(daysSince('2026-12-15', TODAY), 0)
    assert.equal(daysSince('2026-12-14', TODAY), 1)
  })

  test('date ISO avec heure (jour local de l’instant)', () => {
    // Midi UTC : même jour calendaire dans tous les fuseaux de -11 h à +11 h.
    assert.equal(daysSince('2026-12-01T12:00:00+00:00', TODAY), 14)
    assert.equal(daysSince('2026-12-01T12:00:00.123456Z', TODAY), 14)
    assert.equal(daysSince('2026-12-01 12:00:00+00', TODAY), 14)
  })

  test('l’heure de la journée ne change pas le nombre de jours', () => {
    assert.equal(daysSince('2026-12-14', new Date(2026, 11, 15, 0, 0, 1)), 1)
    assert.equal(daysSince('2026-12-14', new Date(2026, 11, 15, 23, 59, 59)), 1)
    assert.equal(daysSince('2026-12-15', new Date(2026, 11, 15, 23, 59, 59)), 0)
  })

  test('date future → 0', () => {
    assert.equal(daysSince('2026-12-16', TODAY), 0)
    assert.equal(daysSince('2030-01-01', TODAY), 0)
  })

  test('date invalide ou absente → 0', () => {
    for (const v of ['', '   ', null, undefined, 'abc', '2026-13-45', '2026-02-30', '15/12/2026', '12', 42, {}]) {
      assert.equal(daysSince(v, TODAY), 0, `valeur : ${String(v)}`)
    }
  })

  test('passage à l’heure d’été et d’hiver (Europe)', () => {
    // 29/03/2026 : la journée ne dure que 23 h ; 25/10/2026 : 25 h.
    assert.equal(daysSince('2026-03-28', new Date(2026, 2, 30, 0, 30)), 2)
    assert.equal(daysSince('2026-03-29', new Date(2026, 2, 29, 23, 59)), 0)
    assert.equal(daysSince('2026-03-29', new Date(2026, 2, 30, 0, 1)), 1)
    assert.equal(daysSince('2026-10-24', new Date(2026, 9, 26, 0, 10)), 2)
    assert.equal(daysSince('2026-10-25', new Date(2026, 9, 25, 23, 59)), 0)
    assert.equal(daysSince('2026-01-01', new Date(2026, 11, 31, 23, 59)), 364)
  })

  test('même résultat dans plusieurs fuseaux horaires (sous-processus avec TZ)', () => {
    const script = `
      import { daysSince } from ${JSON.stringify(new URL('./reclamations.js', import.meta.url).href)}
      const r = [
        daysSince('2026-03-28', new Date(2026, 2, 30, 0, 30)),
        daysSince('2026-03-29', new Date(2026, 2, 29, 23, 59)),
        daysSince('2026-10-24', new Date(2026, 9, 26, 0, 10)),
        daysSince('2026-11-10', new Date(2026, 10, 12, 23, 59)),
        daysSince('2026-12-01', new Date(2026, 11, 15, 12)),
      ]
      console.log(JSON.stringify(r))
    `
    for (const tz of ['Europe/Paris', 'Africa/Abidjan', 'America/Los_Angeles', 'Pacific/Auckland', 'America/Sao_Paulo']) {
      const sortie = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      })
      assert.deepEqual(JSON.parse(sortie), [2, 0, 2, 2, 14], `fuseau ${tz}`)
    }
  })
})

describe('formatDateFr', () => {
  test('jj/mm/aaaa', () => {
    assert.equal(formatDateFr('2026-12-01'), '01/12/2026')
    assert.equal(formatDateFr('2026-03-09'), '09/03/2026')
    assert.equal(formatDateFr('2026-12-01T12:00:00+00:00'), '01/12/2026')
  })
  test('illisible → chaîne vide', () => {
    assert.equal(formatDateFr(''), '')
    assert.equal(formatDateFr(null), '')
    assert.equal(formatDateFr('n’importe quoi'), '')
  })
})

describe('isActive / urgency', () => {
  test('isActive', () => {
    assert.equal(isActive({ statut: 'ouverte' }), true)
    assert.equal(isActive({ statut: 'a_verifier' }), true)
    assert.equal(isActive({ statut: 'reglee' }), false)
    assert.equal(isActive({ statut: 'annulee' }), false)
    assert.equal(isActive({}), false)
    assert.equal(isActive(null), false)
  })

  test('bornes 29 / 30 / 59 / 60 jours', () => {
    const u = (jours, statut = 'ouverte') => urgency(claim({ date_constat: iso(jours), statut }), TODAY)
    assert.equal(u(0), 'recente')
    assert.equal(u(29), 'recente')
    assert.equal(u(30), 'a_relancer')
    assert.equal(u(59), 'a_relancer')
    assert.equal(u(60), 'a_trancher')
    assert.equal(u(400), 'a_trancher')
    // Même règle pour une réclamation reprise « à vérifier ».
    assert.equal(u(29, 'a_verifier'), 'recente')
    assert.equal(u(60, 'a_verifier'), 'a_trancher')
  })

  test('null si la réclamation n’est plus active', () => {
    assert.equal(urgency(claim({ statut: 'reglee', date_constat: iso(90) }), TODAY), null)
    assert.equal(urgency(claim({ statut: 'annulee', date_constat: iso(90) }), TODAY), null)
  })

  test('une relance récente ne remet pas l’âge à zéro', () => {
    const c = claim({ date_constat: iso(70), nb_relances: 3, derniere_relance: new Date(2026, 11, 14).toISOString() })
    assert.equal(urgency(c, TODAY), 'a_trancher')
  })
})

describe('montantEur', () => {
  test('quantité × prix', () => {
    assert.equal(montantEur({ quantite: 2, prix_eur: 3.5 }), 7)
    assert.equal(montantEur({ quantite: 3, prix_eur: 0.1 }), 0.3)
    assert.equal(montantEur({ quantite: 4, prix_eur: 1.2345 }), 4.938)
  })
  test('prix inconnu → null ; prix zéro connu → 0', () => {
    assert.equal(montantEur({ quantite: 2, prix_eur: null }), null)
    assert.equal(montantEur({ quantite: 2 }), null)
    assert.equal(montantEur({ quantite: 2, prix_eur: '' }), null)
    assert.equal(montantEur({ quantite: 2, prix_eur: 0 }), 0)
  })
})

describe('summarize', () => {
  const liste = () => [
    claim({ type: 'facture_non_livre', quantite: 2, prix_eur: 10, date_constat: iso(5) }), // récente
    claim({ type: 'facture_non_livre', quantite: 1, prix_eur: 4.5, date_constat: iso(30) }), // à relancer
    claim({ type: 'livre_non_facture', quantite: 3, prix_eur: 2, date_constat: iso(60) }), // à trancher
    claim({ type: 'livre_non_facture', quantite: 1, prix_eur: null, date_constat: iso(10) }), // sans prix
    claim({ type: 'facture_non_livre', quantite: 5, prix_eur: 1, date_constat: iso(100), statut: 'a_verifier', origine: 'reprise' }),
    claim({ type: 'facture_non_livre', quantite: 9, prix_eur: 99, statut: 'reglee' }), // ignorée
    claim({ type: 'livre_non_facture', quantite: 9, prix_eur: 99, statut: 'annulee' }), // ignorée
  ]

  test('avec prix', () => {
    const s = summarize(liste(), TODAY)
    assert.deepEqual(s, {
      actives: 5,
      aVerifier: 1,
      aRelancer: 3, // 30 j, 60 j, 100 j
      aTrancher: 2, // 60 j, 100 j
      montantFactureNonLivreEur: 29.5, // 20 + 4,5 + 5
      montantLivreNonFactureEur: 6,
      nbSansPrix: 1,
    })
  })

  test('sans aucun prix : montants à zéro, tout est compté « sans prix »', () => {
    const s = summarize(
      [claim({ prix_eur: null }), claim({ prix_eur: null, type: 'livre_non_facture' })],
      TODAY,
    )
    assert.equal(s.actives, 2)
    assert.equal(s.nbSansPrix, 2)
    assert.equal(s.montantFactureNonLivreEur, 0)
    assert.equal(s.montantLivreNonFactureEur, 0)
  })

  test('liste vide ou absente', () => {
    const zero = {
      actives: 0,
      aVerifier: 0,
      aRelancer: 0,
      aTrancher: 0,
      montantFactureNonLivreEur: 0,
      montantLivreNonFactureEur: 0,
      nbSansPrix: 0,
    }
    assert.deepEqual(summarize([], TODAY), zero)
    assert.deepEqual(summarize(undefined, TODAY), zero)
  })

  test('pas de bruit de virgule flottante dans les sommes', () => {
    const s = summarize([claim({ quantite: 1, prix_eur: 0.1 }), claim({ quantite: 1, prix_eur: 0.2 })], TODAY)
    assert.equal(s.montantFactureNonLivreEur, 0.3)
  })
})

describe('groupBySupplier / claimsForRelance', () => {
  test('groupBySupplier : trié par nom, sans tenir compte de la casse', () => {
    const groupes = groupBySupplier([
      claim({ supplier_name: 'Toko' }),
      claim({ supplier_name: 'La Poste' }),
      claim({ supplier_name: 'champeaux' }),
      claim({ supplier_name: 'Toko' }),
      claim({ supplier_name: ' La Poste ' }),
    ])
    assert.deepEqual(
      groupes.map((g) => [g.supplier, g.claims.length]),
      [['champeaux', 1], ['La Poste', 2], ['Toko', 2]],
    )
  })

  test('claimsForRelance : actives du fournisseur, plus anciennes d’abord', () => {
    const a = claim({ designation: 'A', date_constat: iso(10) })
    const b = claim({ designation: 'B', date_constat: iso(40) })
    const c = claim({ designation: 'C', date_constat: iso(25), statut: 'a_verifier' })
    const d = claim({ designation: 'D', date_constat: iso(50), statut: 'reglee' })
    const e = claim({ designation: 'E', date_constat: iso(60), statut: 'annulee' })
    const f = claim({ designation: 'F', date_constat: iso(70), supplier_name: 'Toko' })
    const g = claim({ designation: 'G', date_constat: iso(40) }) // même date que B : B (saisie plus tôt) d'abord
    const res = claimsForRelance([a, b, c, d, e, f, g], 'Champeaux')
    // C (« à vérifier », jamais confirmée) n'est PAS relancée : la relancer la
    // ferait passer « ouverte » sans que personne ait vérifié.
    assert.deepEqual(res.map((x) => x.designation), ['B', 'G', 'A'])
    const avec = claimsForRelance([a, b, c, d, e, f, g], 'Champeaux', { includeAVerifier: true })
    assert.deepEqual(avec.map((x) => x.designation), ['B', 'G', 'C', 'A'])
  })

  test('claimsForRelance : une réclamation « à vérifier » seule ne donne rien à relancer', () => {
    const v = claim({ statut: 'a_verifier', origine: 'reprise', date_constat: iso(200) })
    assert.deepEqual(claimsForRelance([v], 'Champeaux'), [])
    assert.equal(claimsForRelance([v], 'Champeaux', { includeAVerifier: true }).length, 1)
  })

  test('supplierKey / cleanSupplierName : casse, accents et espaces ne font pas un autre fournisseur', () => {
    assert.equal(supplierKey('PHARMACIE DE CHAMPEAUX'), supplierKey('Pharmacie de Champeaux'))
    assert.equal(supplierKey('Pharmacie de  Champeaux '), supplierKey('pharmacie de champeaux'))
    assert.equal(supplierKey('Pharmacie Saint-Clément'), supplierKey('pharmacie saint-clement'))
    assert.notEqual(supplierKey('Champeaux'), supplierKey('PHARMACIE DE CHAMPEAUX'))
    assert.equal(supplierKey(null), '')
    assert.equal(supplierKey('   '), '')
    assert.equal(cleanSupplierName('  Pharmacie  de \t Champeaux '), 'Pharmacie de Champeaux')
  })

  test('groupBySupplier : une seule entrée pour « PHARMACIE DE CHAMPEAUX », « Pharmacie de Champeaux » et deux espaces', () => {
    const groupes = groupBySupplier([
      claim({ supplier_name: 'PHARMACIE DE CHAMPEAUX' }),
      claim({ supplier_name: 'Pharmacie de Champeaux' }),
      claim({ supplier_name: 'Pharmacie de  Champeaux' }),
      claim({ supplier_name: 'Toko' }),
    ])
    assert.deepEqual(groupes.map((g) => [g.supplier, g.claims.length]), [['PHARMACIE DE CHAMPEAUX', 3], ['Toko', 1]])
  })

  test('claimsForRelance : les variantes d’écriture du fournisseur sont toutes relancées ensemble', () => {
    const liste = [
      claim({ supplier_name: 'PHARMACIE DE CHAMPEAUX', designation: 'A' }),
      claim({ supplier_name: 'Pharmacie de Champeaux', designation: 'B' }),
      claim({ supplier_name: 'Pharmacie de  Champeaux', designation: 'C' }),
      claim({ supplier_name: 'Toko', designation: 'D' }),
    ]
    for (const nom of ['PHARMACIE DE CHAMPEAUX', 'Pharmacie de Champeaux', 'pharmacie de champeaux ']) {
      assert.deepEqual(claimsForRelance(liste, nom).map((x) => x.designation).sort(), ['A', 'B', 'C'], nom)
    }
  })

  test('canonicalSupplierName : reprend l’écriture du fournisseur connu, sinon le texte nettoyé', () => {
    const connus = ['PHARMACIE DE CHAMPEAUX', 'PHARMACIE DE LA POSTE']
    assert.equal(canonicalSupplierName('pharmacie de champeaux', connus), 'PHARMACIE DE CHAMPEAUX')
    assert.equal(canonicalSupplierName('  Pharmacie  de la poste ', connus), 'PHARMACIE DE LA POSTE')
    assert.equal(canonicalSupplierName('  Toko   Pharma ', connus), 'Toko Pharma')
    assert.equal(canonicalSupplierName('Champeaux', connus), 'Champeaux') // autre clé : pas de devinette
    assert.equal(canonicalSupplierName('', connus), '')
    assert.equal(canonicalSupplierName('X'), 'X')
  })

  test('claimsForRelance : sans fournisseur ou inconnu → liste vide, entrée non modifiée', () => {
    const entree = [claim(), claim({ supplier_name: 'Toko' })]
    const copie = [...entree]
    assert.deepEqual(claimsForRelance(entree, ''), [])
    assert.deepEqual(claimsForRelance(entree, null), [])
    assert.deepEqual(claimsForRelance(entree, 'Inconnu'), [])
    assert.deepEqual(entree, copie)
    assert.equal(claimsForRelance(entree, 'Toko').length, 1)
  })
})

describe('whatsappUrl', () => {
  test('préfixe et encodage', () => {
    const texte = 'Bonjour,\n2 × DOLIPRANE & EFFERALGAN — 50% d’écart ?'
    const url = whatsappUrl(texte)
    assert.ok(url.startsWith('https://wa.me/?text='))
    assert.equal(url, 'https://wa.me/?text=' + encodeURIComponent(texte))
    assert.equal(new URL(url).searchParams.get('text'), texte)
  })
  test('accents, retours à la ligne et & sont encodés', () => {
    const url = whatsappUrl('é\nà & b')
    assert.ok(url.includes('%C3%A9'), 'accent')
    assert.ok(url.includes('%0A'), 'retour à la ligne')
    assert.ok(url.includes('%26'), 'esperluette')
    assert.ok(!url.slice('https://wa.me/?text='.length).includes('&'), 'aucun & brut')
    assert.ok(!url.includes('\n'))
    assert.ok(!url.includes(' '))
  })
})

describe('buildWhatsappMessage', () => {
  const facture = (over = {}) => claim({ type: 'facture_non_livre', designation: 'AMOXICILLINE 500 MG GELULE B/12', quantite: 2, bl_reference: 'F-2201', date_constat: iso(43), ...over })
  const livre = (over = {}) => claim({ type: 'livre_non_facture', designation: 'EFFERALGAN 500 MG CPR B/16', quantite: 1, bl_reference: 'F-2202', date_constat: iso(1), ...over })

  test('deux blocs, dans l’ordre, avec le format de ligne attendu', () => {
    const msg = buildWhatsappMessage([livre(), facture()], { today: TODAY })
    const iFacture = msg.indexOf('*Facturé non livré*')
    const iLivre = msg.indexOf('*Livré non facturé*')
    assert.ok(iFacture >= 0 && iLivre > iFacture, 'les deux titres en gras, facturé non livré d’abord')
    assert.ok(msg.startsWith('Bonjour,'))
    assert.ok(msg.includes('- 2 × AMOXICILLINE 500 MG GELULE B/12 — facture N° F-2201 (constaté le ' + formatDateFr(iso(43)) + ', il y a 43 jours)'))
    assert.ok(msg.includes('- 1 × EFFERALGAN 500 MG CPR B/16 — facture N° F-2202 (constaté le ' + formatDateFr(iso(1)) + ', il y a 1 jour)'))
    assert.ok(msg.includes('prochaine livraison'))
    assert.ok(msg.includes('prochaine facture'))
    assert.ok(msg.trimEnd().endsWith('Pharmacie Saint Clément'))
  })

  test('aucun prix dans le message', () => {
    const msg = buildWhatsappMessage([facture({ prix_eur: 12.34 }), livre({ prix_eur: 7.77 })], { today: TODAY })
    assert.ok(!msg.includes('12,34') && !msg.includes('12.34') && !msg.includes('7,77') && !msg.includes('7.77'))
    assert.ok(!msg.includes('€'))
    assert.ok(!/prix/i.test(msg))
  })

  test('un seul type : pas de bloc vide', () => {
    const seulFacture = buildWhatsappMessage([facture()], { today: TODAY })
    assert.ok(seulFacture.includes('*Facturé non livré*'))
    assert.ok(!seulFacture.includes('*Livré non facturé*'))
    const seulLivre = buildWhatsappMessage([livre()], { today: TODAY })
    assert.ok(seulLivre.includes('*Livré non facturé*'))
    assert.ok(!seulLivre.includes('*Facturé non livré*'))
  })

  test('singulier / pluriel', () => {
    const un = buildWhatsappMessage([facture({ date_constat: iso(1) })], { today: TODAY })
    assert.ok(un.includes('il y a 1 jour)'))
    assert.ok(!un.includes('jours)'))
    assert.ok(un.includes('Voici notre réclamation encore ouverte'))
    assert.ok(un.includes('ce produit manquant arrivera'))

    const plusieurs = buildWhatsappMessage([facture({ date_constat: iso(2) }), facture({ date_constat: iso(9) })], { today: TODAY })
    assert.ok(plusieurs.includes('il y a 2 jours)'))
    assert.ok(plusieurs.includes('Voici nos réclamations encore ouvertes'))
    assert.ok(plusieurs.includes('ces produits manquants arriveront'))

    const aujourdhui = buildWhatsappMessage([facture({ date_constat: iso(0) })], { today: TODAY })
    assert.ok(aujourdhui.includes("aujourd'hui)"))
    assert.ok(!aujourdhui.includes('il y a 0'))
  })

  test('ligne sans facture : pas de « facture N° » vide', () => {
    const msg = buildWhatsappMessage([facture({ bl_reference: '' })], { today: TODAY })
    assert.ok(!msg.includes('facture N°'))
    assert.ok(msg.includes('- 2 × AMOXICILLINE 500 MG GELULE B/12 (constaté le '))
  })

  test('référence sans chiffre (réclamation reprise) : écrite telle quelle', () => {
    const msg = buildWhatsappMessage([facture({ bl_reference: 'livraison de mars', origine: 'reprise' })], { today: TODAY })
    assert.ok(msg.includes('— livraison de mars (constaté le '))
    assert.ok(!msg.includes('facture N° livraison'))
  })

  test('confusion : mention de l’autre produit, ou mention générique', () => {
    const groupe = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const f = facture({ designation: 'AMOXICILLINE 500 MG', groupe_confusion: groupe })
    const l = livre({ designation: 'AMOXICILLINE 1 G', groupe_confusion: groupe })
    const msg = buildWhatsappMessage([f, l], { today: TODAY })
    assert.ok(msg.includes('AMOXICILLINE 500 MG — facture N° F-2201 (constaté le ' + formatDateFr(iso(43)) + ', il y a 43 jours) (confusion avec AMOXICILLINE 1 G)'))
    assert.ok(msg.includes('(confusion avec AMOXICILLINE 500 MG)'))
    // L'autre ligne n'est pas dans la liste (déjà réglée) : mention générique.
    const seule = buildWhatsappMessage([f], { today: TODAY })
    assert.ok(seule.includes('(confusion de produit)'))
    // Pas de confusion : rien.
    assert.ok(!buildWhatsappMessage([facture()], { today: TODAY }).includes('confusion'))
  })

  test('aucune ligne → chaîne vide', () => {
    assert.equal(buildWhatsappMessage([], { today: TODAY }), '')
    assert.equal(buildWhatsappMessage(undefined, { today: TODAY }), '')
  })

  test('nom de la pharmacie personnalisable, quantités décimales à la française', () => {
    const msg = buildWhatsappMessage([facture({ quantite: 1.5 })], { today: TODAY, pharmacie: 'Pharmacie Test' })
    assert.ok(msg.trimEnd().endsWith('Pharmacie Test'))
    assert.ok(msg.includes('- 1,5 × '))
  })

  test('les plus anciennes d’abord dans un bloc', () => {
    const msg = buildWhatsappMessage(
      [facture({ designation: 'RECENT', date_constat: iso(3) }), facture({ designation: 'ANCIEN', date_constat: iso(50) })],
      { today: TODAY },
    )
    assert.ok(msg.indexOf('ANCIEN') < msg.indexOf('RECENT'))
  })
})

describe('normalizeClaimInput', () => {
  test('rogne les textes, convertit les nombres, vide → null (champs facultatifs)', () => {
    const n = normalizeClaimInput({
      supplier_name: '  Champeaux ',
      bl_reference: ' F-12 ',
      type: 'facture_non_livre',
      designation: '  DOLIPRANE  ',
      quantite: ' 3 ',
      prix_eur: '1,25',
      code_mediciel: '   ',
      cip: '',
      note: '  ',
      saisi_par: ' Awa ',
      date_constat: '',
    })
    assert.deepEqual(n, {
      supplier_name: 'Champeaux',
      bl_reference: 'F-12',
      type: 'facture_non_livre',
      groupe_confusion: null,
      code_mediciel: null,
      cip: null,
      designation: 'DOLIPRANE',
      quantite: 3,
      prix_eur: 1.25,
      date_constat: null,
      saisi_par: 'Awa',
      note: null,
      origine: null,
    })
  })

  test('fournisseur : espaces multiples réduits à l’enregistrement', () => {
    assert.equal(normalizeClaimInput({ supplier_name: ' Pharmacie de   Champeaux ' }).supplier_name, 'Pharmacie de Champeaux')
  })

  test('champs obligatoires absents : chaîne vide (la validation le dira), pas d’exception', () => {
    const n = normalizeClaimInput({})
    assert.equal(n.supplier_name, '')
    assert.equal(n.bl_reference, '')
    assert.equal(n.designation, '')
    assert.equal(n.quantite, null)
    assert.equal(n.prix_eur, null)
    assert.doesNotThrow(() => normalizeClaimInput(null))
    assert.doesNotThrow(() => normalizeClaimInput(undefined))
  })

  test('ne garde que les colonnes écrivables (pas d’id, de statut…)', () => {
    const n = normalizeClaimInput({ id: 5, statut: 'reglee', nb_relances: 2, designation: 'X' })
    assert.ok(!('id' in n) && !('statut' in n) && !('nb_relances' in n))
  })

  test('nombres : virgule décimale, espaces, texte → NaN', () => {
    assert.equal(normalizeClaimInput({ quantite: '1,5' }).quantite, 1.5)
    assert.equal(normalizeClaimInput({ quantite: '1 200' }).quantite, 1200)
    assert.equal(normalizeClaimInput({ quantite: 4 }).quantite, 4)
    assert.ok(Number.isNaN(normalizeClaimInput({ quantite: 'abc' }).quantite))
    assert.ok(Number.isNaN(normalizeClaimInput({ quantite: '0x10' }).quantite))
    assert.ok(Number.isNaN(normalizeClaimInput({ prix_eur: 'gratuit' }).prix_eur))
    assert.equal(normalizeClaimInput({ prix_eur: '' }).prix_eur, null)
    assert.equal(normalizeClaimInput({ prix_eur: 0 }).prix_eur, 0)
  })

  test('idempotent', () => {
    const une = normalizeClaimInput({ supplier_name: ' A ', quantite: '2,5', prix_eur: 'x' })
    assert.deepEqual(normalizeClaimInput(une), une)
  })
})

describe('validateClaimInput', () => {
  const valide = () => ({
    supplier_name: 'Champeaux',
    bl_reference: 'F-1',
    type: 'facture_non_livre',
    designation: 'DOLIPRANE',
    quantite: 1,
  })
  const erreurs = (over, opts) => validateClaimInput({ ...valide(), ...over }, { today: TODAY, ...opts }).errors

  test('saisie correcte', () => {
    assert.deepEqual(validateClaimInput(valide(), { today: TODAY }), { ok: true, errors: [] })
    assert.equal(validateClaimInput({ ...valide(), prix_eur: '', date_constat: '2026-12-15' }, { today: TODAY }).ok, true)
  })

  test('quantité 0, négative, texte, vide', () => {
    assert.deepEqual(erreurs({ quantite: 0 }), ['La quantité doit être supérieure à zéro.'])
    assert.deepEqual(erreurs({ quantite: -2 }), ['La quantité doit être supérieure à zéro.'])
    assert.deepEqual(erreurs({ quantite: '-1' }), ['La quantité doit être supérieure à zéro.'])
    assert.deepEqual(erreurs({ quantite: 'abc' }), ['La quantité doit être un nombre.'])
    assert.deepEqual(erreurs({ quantite: '' }), ['Indiquez la quantité.'])
    assert.deepEqual(erreurs({ quantite: undefined }), ['Indiquez la quantité.'])
    assert.deepEqual(erreurs({ quantite: Infinity }), ['La quantité doit être un nombre.'])
    assert.equal(erreurs({ quantite: 100001 }).length, 1)
    assert.deepEqual(erreurs({ quantite: 100000 }), [])
    assert.deepEqual(erreurs({ quantite: '1,5' }), [])
  })

  test('désignation, fournisseur, facture vides', () => {
    assert.deepEqual(erreurs({ designation: '' }), ['Indiquez le produit concerné.'])
    assert.deepEqual(erreurs({ designation: '    ' }), ['Indiquez le produit concerné.'])
    assert.deepEqual(erreurs({ designation: undefined }), ['Indiquez le produit concerné.'])
    assert.deepEqual(erreurs({ supplier_name: ' ' }), ['Indiquez le fournisseur.'])
    assert.deepEqual(erreurs({ bl_reference: '' }), ['Indiquez le numéro de la facture (ou de la livraison).'])
  })

  test('plusieurs erreurs à la fois', () => {
    const r = validateClaimInput({}, { today: TODAY })
    assert.equal(r.ok, false)
    assert.equal(r.errors.length, 4) // fournisseur, facture, produit, quantité
  })

  test('prix : vide accepté (inconnu), négatif ou texte refusé, zéro accepté', () => {
    assert.deepEqual(erreurs({ prix_eur: null }), [])
    assert.deepEqual(erreurs({ prix_eur: '' }), [])
    assert.deepEqual(erreurs({ prix_eur: 0 }), [])
    assert.deepEqual(erreurs({ prix_eur: '2,50' }), [])
    assert.deepEqual(erreurs({ prix_eur: -1 }), ['Le prix ne peut pas être négatif.'])
    assert.equal(erreurs({ prix_eur: 'cher' }).length, 1)
  })

  test('type : facultatif sauf si exigé, refusé s’il est inconnu', () => {
    assert.deepEqual(erreurs({ type: undefined }), [])
    assert.deepEqual(erreurs({ type: undefined }, { requireType: true }), ['Choisissez le type de réclamation.'])
    assert.deepEqual(erreurs({ type: 'livre_non_facture' }, { requireType: true }), [])
    assert.equal(erreurs({ type: 'perdu' }).length, 1)
  })

  test('date du constat : format, existence, pas dans le futur', () => {
    assert.deepEqual(erreurs({ date_constat: '2026-12-15' }), [])
    assert.deepEqual(erreurs({ date_constat: '2026-01-31' }), [])
    assert.equal(erreurs({ date_constat: '2026-12-16' }).length, 1)
    assert.equal(erreurs({ date_constat: '15/12/2026' }).length, 1)
    assert.equal(erreurs({ date_constat: '2026-02-30' }).length, 1)
  })

  test('longueurs comme les contraintes de la base', () => {
    assert.equal(erreurs({ supplier_name: 'x'.repeat(201) }).length, 1)
    assert.deepEqual(erreurs({ supplier_name: 'x'.repeat(200) }), [])
    assert.equal(erreurs({ designation: 'x'.repeat(301) }).length, 1)
    assert.equal(erreurs({ bl_reference: 'x'.repeat(201) }).length, 1)
    assert.equal(erreurs({ saisi_par: 'x'.repeat(101) }).length, 1)
    assert.equal(erreurs({ note: 'x'.repeat(1001) }).length, 1)
    assert.deepEqual(erreurs({ note: 'x'.repeat(1000) }), [])
  })
})

describe('lignes à écrire', () => {
  test('newUuid : format v4, différent à chaque appel', () => {
    const a = newUuid()
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.notEqual(a, newUuid())
  })

  test('newUuid : repli quand crypto.randomUUID n’existe pas (contexte non sécurisé)', () => {
    const d = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: (b) => globalThis.__sansUuid(b) }, configurable: true })
    globalThis.__sansUuid = (b) => { for (let i = 0; i < b.length; i += 1) b[i] = (i * 17 + 3) & 0xff; return b }
    try {
      assert.match(newUuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    } finally {
      delete globalThis.__sansUuid
      if (d) Object.defineProperty(globalThis, 'crypto', d)
      else delete globalThis.crypto
    }
  })

  test('buildClaimRow : n’envoie pas date_constat ni origine vides (valeurs par défaut de la base)', () => {
    const { row, errors } = buildClaimRow({ supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: '2', type: 'livre_non_facture' })
    assert.deepEqual(errors, [])
    assert.ok(!('date_constat' in row) && !('origine' in row))
    assert.equal(row.quantite, 2)
    const avecDate = buildClaimRow({ supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: 1, type: 'livre_non_facture', date_constat: '2026-12-01' })
    assert.equal(avecDate.row.date_constat, '2026-12-01')
  })

  test('buildClaimRow : sans type → erreur, pas de ligne', () => {
    const r = buildClaimRow({ supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: 1 })
    assert.equal(r.row, null)
    assert.deepEqual(r.errors, ['Choisissez le type de réclamation.'])
  })

  test('buildConfusionRows : deux lignes, mêmes fournisseur/facture/groupe, types opposés', () => {
    const { rows, errors } = buildConfusionRows(
      {
        facture: { designation: 'AMOXICILLINE 500', quantite: 2, prix_eur: 3, code_mediciel: '111' },
        livre: { designation: 'AMOXICILLINE 1G', quantite: 2, cip: '999' },
        common: { supplier_name: 'Champeaux', bl_reference: 'F-9', saisi_par: 'Awa', note: 'boîte inversée', date_constat: '2026-12-10' },
      },
      'groupe-test',
    )
    assert.deepEqual(errors, [])
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((r) => r.type), ['facture_non_livre', 'livre_non_facture'])
    assert.ok(rows.every((r) => r.groupe_confusion === 'groupe-test' && r.supplier_name === 'Champeaux' && r.bl_reference === 'F-9' && r.date_constat === '2026-12-10' && r.note === 'boîte inversée'))
    assert.equal(rows[0].prix_eur, 3)
    assert.equal(rows[0].code_mediciel, '111')
    assert.equal(rows[1].prix_eur, null)
    assert.equal(rows[1].cip, '999')
    // Les deux lignes ont exactement les mêmes colonnes (insertion en bloc).
    assert.deepEqual(Object.keys(rows[0]).sort(), Object.keys(rows[1]).sort())
  })

  test('buildConfusionRows : erreurs propres à un produit préfixées, erreurs communes une seule fois', () => {
    const { rows, errors } = buildConfusionRows({
      facture: { designation: '', quantite: 1 },
      livre: { designation: 'B', quantite: 0 },
      common: { supplier_name: '', bl_reference: 'F-9' },
    })
    assert.deepEqual(rows, [])
    assert.deepEqual(errors, [
      'Indiquez le fournisseur.',
      'Produit facturé : Indiquez le produit concerné.',
      'Produit reçu à la place : La quantité doit être supérieure à zéro.',
    ])
  })

  test('buildConfusionRows : produit reçu identique au produit facturé → refusé', () => {
    const common = { supplier_name: 'Champeaux', bl_reference: 'F-9' }
    // Même désignation, à la casse, aux accents et aux espaces près.
    const memeNom = buildConfusionRows({
      facture: { designation: 'X 500', quantite: 1 },
      livre: { designation: '  x  500 ', quantite: 1 },
      common,
    })
    assert.deepEqual(memeNom.rows, [])
    assert.deepEqual(memeNom.errors, [MSG_CONFUSION_IDENTIQUE])
    // Même code Médiciel : c'est le même produit, quel que soit le libellé.
    const memeCode = buildConfusionRows({
      facture: { designation: 'DOLIPRANE 1000', code_mediciel: '42', quantite: 1 },
      livre: { designation: 'DOLIPRANE 1 G', code_mediciel: '42', quantite: 1 },
      common,
    })
    assert.deepEqual(memeCode.errors, [MSG_CONFUSION_IDENTIQUE])
    // Même nom mais codes (ou CIP) différents : deux produits, la confusion est valable.
    const codesDifferents = buildConfusionRows({
      facture: { designation: 'AMOXICILLINE 500', code_mediciel: '1', quantite: 1 },
      livre: { designation: 'AMOXICILLINE 500', code_mediciel: '2', quantite: 1 },
      common,
    })
    assert.deepEqual(codesDifferents.errors, [])
    assert.equal(codesDifferents.rows.length, 2)
    const cipDifferents = buildConfusionRows({
      facture: { designation: 'AMOXICILLINE 500', cip: '111', quantite: 1 },
      livre: { designation: 'AMOXICILLINE 500', cip: '222', quantite: 1 },
      common,
    })
    assert.deepEqual(cipDifferents.errors, [])
  })

  test('sameProduct : codes, puis CIP, puis désignation', () => {
    assert.equal(sameProduct({ code_mediciel: '1' }, { code_mediciel: '1', designation: 'autre' }), true)
    assert.equal(sameProduct({ code_mediciel: '1', designation: 'A' }, { code_mediciel: '2', designation: 'A' }), false)
    assert.equal(sameProduct({ cip: '9', designation: 'A' }, { cip: '9', designation: 'B' }), true)
    assert.equal(sameProduct({ cip: '9', designation: 'A' }, { cip: '8', designation: 'A' }), false)
    assert.equal(sameProduct({ designation: 'Éfféralgan 500' }, { designation: 'EFFERALGAN  500' }), true)
    assert.equal(sameProduct({ designation: '' }, { designation: '' }), false)
    assert.equal(sameProduct({ code_mediciel: '1', designation: 'A' }, { designation: 'A' }), true) // un seul code : on compare le nom
  })

  test('findDuplicateClaims : même fournisseur, facture, type et produit, parmi les actives seulement', () => {
    const base = { supplier_name: 'PHARMACIE DE CHAMPEAUX', bl_reference: '260016393', type: 'facture_non_livre', designation: 'TANGANIL AMP INJ 5ML B/5' }
    const existante = claim({ ...base })
    const liste = [
      existante,
      claim({ ...base, statut: 'reglee' }), // plus active : ne compte pas
      claim({ ...base, type: 'livre_non_facture' }), // autre type
      claim({ ...base, bl_reference: '260016394' }), // autre facture
      claim({ ...base, designation: 'DOLIPRANE' }), // autre produit
      claim({ ...base, supplier_name: 'Toko' }), // autre fournisseur
    ]
    const candidat = { ...base, supplier_name: 'pharmacie de champeaux', designation: 'tanganil amp inj 5ml b/5' }
    assert.deepEqual(findDuplicateClaims(liste, candidat), [existante])
    assert.deepEqual(findDuplicateClaims(liste, { ...candidat, bl_reference: '' }), [])
    assert.deepEqual(findDuplicateClaims(liste, { ...candidat, designation: 'AUTRE' }), [])
    assert.deepEqual(findDuplicateClaims(undefined, candidat), [])
    // Réclamation « à vérifier » : active, donc signalée.
    const verif = claim({ ...base, statut: 'a_verifier' })
    assert.deepEqual(findDuplicateClaims([verif], candidat), [verif])
  })

  test('buildConfusionRows : sans paramètres, ne plante pas', () => {
    const r = buildConfusionRows()
    assert.deepEqual(r.rows, [])
    assert.ok(r.errors.length > 0)
  })

  test('buildEventRows : un événement par id, ids dédoublonnés, textes nettoyés', () => {
    const { rows, errors } = buildEventRows([3, 4, 3, '5'], { event: 'regle', bl_reference: ' F-77 ', note: '  ok ', saisi_par: '', quantite: '' })
    assert.deepEqual(errors, [])
    assert.deepEqual(rows, [
      { reclamation_id: 3, event: 'regle', bl_reference: 'F-77', quantite: null, note: 'ok', saisi_par: null },
      { reclamation_id: 4, event: 'regle', bl_reference: 'F-77', quantite: null, note: 'ok', saisi_par: null },
      { reclamation_id: 5, event: 'regle', bl_reference: 'F-77', quantite: null, note: 'ok', saisi_par: null },
    ])
  })

  test('buildEventRows : un id seul accepté ; événement inconnu, id absurde, liste vide refusés', () => {
    assert.equal(buildEventRows(7, { event: 'annule' }).rows.length, 1)
    assert.ok(buildEventRows([1], { event: 'supprime' }).errors.length > 0)
    assert.ok(buildEventRows([1], {}).errors.length > 0)
    assert.ok(buildEventRows([0], { event: 'relance' }).errors.length > 0)
    assert.ok(buildEventRows([-3], { event: 'relance' }).errors.length > 0)
    assert.ok(buildEventRows(['abc'], { event: 'relance' }).errors.length > 0)
    assert.ok(buildEventRows([1.5], { event: 'relance' }).errors.length > 0)
    assert.ok(buildEventRows([], { event: 'relance' }).errors.length > 0)
    assert.ok(buildEventRows(null, { event: 'relance' }).errors.length > 0)
    assert.ok(buildEventRows([1], { event: 'relance', quantite: -1 }).errors.length > 0)
    assert.ok(buildEventRows([1], { event: 'relance', note: 'x'.repeat(1001) }).errors.length > 0)
    assert.deepEqual(buildEventRows([1], { event: 'supprime' }).rows, [])
  })
})

describe('dédoublonnage des lectures de bl_lines', () => {
  test('dedupeRecentBls : un BL par couple (n°, fournisseur), le plus récent d’abord, limité', () => {
    const lignes = [
      { bl_reference: 'F-3', supplier_name: 'Toko', created_at: '2026-12-10T10:00:00Z' },
      { bl_reference: 'F-3', supplier_name: 'Toko', created_at: '2026-12-10T10:00:00Z' },
      { bl_reference: 'F-2', supplier_name: 'Champeaux', created_at: '2026-12-05T10:00:00Z' },
      { bl_reference: 'F-3', supplier_name: 'Champeaux', created_at: '2026-12-04T10:00:00Z' }, // même n°, autre fournisseur
      { bl_reference: '', supplier_name: 'Toko', created_at: '2026-12-03T10:00:00Z' }, // sans n° : ignoré
      { bl_reference: 'F-1', supplier_name: 'Toko', created_at: '2026-12-01T10:00:00Z' },
    ]
    assert.deepEqual(dedupeRecentBls(lignes, 60), [
      { bl_reference: 'F-3', supplier_name: 'Toko', created_at: '2026-12-10T10:00:00Z' },
      { bl_reference: 'F-2', supplier_name: 'Champeaux', created_at: '2026-12-05T10:00:00Z' },
      { bl_reference: 'F-3', supplier_name: 'Champeaux', created_at: '2026-12-04T10:00:00Z' },
      { bl_reference: 'F-1', supplier_name: 'Toko', created_at: '2026-12-01T10:00:00Z' },
    ])
    assert.equal(dedupeRecentBls(lignes, 2).length, 2)
    assert.deepEqual(dedupeRecentBls([], 5), [])
  })

  test('dedupeProducts : par code Médiciel sinon par désignation, plus récent gardé, 15 max', () => {
    const lignes = [
      { designation: 'DOLIPRANE 1000', code_mediciel: '100', cip: 'a', prix_achat_eur: 1.2 }, // plus récent
      { designation: 'DOLIPRANE 1000 CPR', code_mediciel: '100', cip: 'a', prix_achat_eur: 1.0 }, // même code : ignoré
      { designation: 'Spasfon', code_mediciel: null, cip: null, prix_achat_eur: 2 },
      { designation: ' SPASFON ', code_mediciel: '', cip: null, prix_achat_eur: 1.9 }, // même désignation : ignoré
      { designation: '', code_mediciel: '5', prix_achat_eur: 1 }, // sans désignation : ignoré
    ]
    assert.deepEqual(dedupeProducts(lignes), [
      { designation: 'DOLIPRANE 1000', code_mediciel: '100', cip: 'a', prix_achat_eur: 1.2 },
      { designation: 'Spasfon', code_mediciel: null, cip: null, prix_achat_eur: 2 },
    ])
    const beaucoup = Array.from({ length: 40 }, (_, i) => ({ designation: `P${i}`, code_mediciel: String(i), prix_achat_eur: 1 }))
    assert.equal(dedupeProducts(beaucoup).length, 15)
  })

  test('dedupeBlLines : un BL exporté deux fois ne double pas ses lignes (quantités non additionnées)', () => {
    const l = (designation, code, qty) => ({ designation, code_mediciel: code, cip: null, qty_livree: qty, prix_achat_eur: 1 })
    const lignes = [l('A', '1', 3), l('B', '2', 1), l('A', '1', 3), l('B', '2', 1)]
    const res = dedupeBlLines(lignes)
    assert.deepEqual(res.map((x) => [x.designation, x.qty_livree]), [['A', 3], ['B', 1]])
  })

  test('dedupeBlLines : un même produit sur deux lignes aux quantités différentes (3 puis 15) = 18 livrés, pas 3', () => {
    const l = (qty, prix = 3.379) => ({ designation: 'ALEPSAL 100MG COMP B/30', code_mediciel: '3289610', cip: '3400932896103', qty_livree: qty, prix_achat_eur: prix })
    const res = dedupeBlLines([l(3), { ...l(1), designation: 'AUTRE', code_mediciel: '9', cip: null }, l(15)])
    assert.deepEqual(res.map((x) => [x.designation, x.qty_livree]), [['ALEPSAL 100MG COMP B/30', 18], ['AUTRE', 1]])
    // Le BL exporté deux fois en plus : les doublons exacts restent écartés, le total ne bouge pas.
    const deux = dedupeBlLines([l(3), l(15), l(3), l(15)])
    assert.equal(deux.length, 1)
    assert.equal(deux[0].qty_livree, 18)
    // Quantités reçues en texte (numeric de Postgres) : additionnées quand même.
    assert.equal(dedupeBlLines([l('3'), l('15')])[0].qty_livree, 18)
    // Même quantité mais prix différents : vraie seconde ligne, additionnée.
    assert.equal(dedupeBlLines([l(3, 1), l(3, 2)])[0].qty_livree, 6)
    // Quantité illisible : on garde la première ligne telle quelle.
    assert.equal(dedupeBlLines([l(3), l(null)])[0].qty_livree, 3)
  })
})

describe('generateReclamationsXlsxBlob', () => {
  const groupe = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const claims = () => [
    claim({ id: 1, type: 'livre_non_facture', designation: 'EFFERALGAN 500', quantite: 1, bl_reference: 'F-2', date_constat: iso(10), prix_eur: 77.77, nb_relances: 1, groupe_confusion: groupe, note: 'boîte inversée' }),
    claim({ id: 2, type: 'facture_non_livre', designation: 'AMOXICILLINE 500', quantite: 2, bl_reference: 'F-2', date_constat: iso(45), prix_eur: 12.34, nb_relances: 2, groupe_confusion: groupe }),
    claim({ id: 3, type: 'facture_non_livre', designation: 'SPASFON', quantite: 4, bl_reference: 'F-1', date_constat: iso(70), prix_eur: 5.55, nb_relances: 0 }),
  ]

  async function lire(blob) {
    const wb = XLSX.read(await blob.arrayBuffer(), { type: 'array' })
    const ws = wb.Sheets[wb.SheetNames[0]]
    // sheet_to_json complète chaque ligne à la largeur de la feuille : on
    // retire les cellules vides de fin pour comparer le contenu réel.
    const lignes = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }).map((l) => {
      const copie = [...l]
      while (copie.length && copie[copie.length - 1] === '') copie.pop()
      return copie
    })
    return { noms: wb.SheetNames, lignes }
  }

  test('feuille « Réclamations », en-tête, colonnes et nombre de lignes', async () => {
    const blob = generateReclamationsXlsxBlob(claims(), { supplierName: 'Champeaux', date: '15/12/2026', today: TODAY })
    assert.ok(blob instanceof Blob)
    assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    const { noms, lignes } = await lire(blob)
    assert.deepEqual(noms, ['Réclamations'])
    assert.deepEqual(lignes[0], ['Fournisseur', 'Champeaux'])
    assert.deepEqual(lignes[1], ['Établi le', '15/12/2026'])
    assert.deepEqual(lignes[2], ['Nombre de lignes', '3'])
    assert.deepEqual(lignes[3], [])
    assert.deepEqual(lignes[4], ['Type', 'Désignation', 'Quantité', 'Facture / BL', 'Constaté le', 'Jours écoulés', 'Relances', 'Note'])
    assert.equal(lignes.length, 4 + 1 + 3)
  })

  test('contenu : facturé non livré d’abord, jours écoulés, relances, confusion en note', async () => {
    const { lignes } = await lire(generateReclamationsXlsxBlob(claims(), { supplierName: 'Champeaux', date: '15/12/2026', today: TODAY }))
    const donnees = lignes.slice(5)
    assert.deepEqual(donnees.map((r) => r[1]), ['SPASFON', 'AMOXICILLINE 500', 'EFFERALGAN 500'])
    assert.deepEqual(donnees[0], ['Facturé non livré', 'SPASFON', 4, 'F-1', formatDateFr(iso(70)), 70, 0])
    assert.equal(donnees[1][0], 'Facturé non livré')
    assert.equal(donnees[1][5], 45)
    assert.equal(donnees[1][6], 2)
    assert.equal(donnees[1][7], 'confusion avec EFFERALGAN 500')
    assert.equal(donnees[2][0], 'Livré non facturé')
    assert.equal(donnees[2][7], 'confusion avec AMOXICILLINE 500 — boîte inversée')
  })

  test('aucune colonne ni valeur de prix dans le fichier destiné au fournisseur', async () => {
    const { lignes } = await lire(generateReclamationsXlsxBlob(claims(), { supplierName: 'Champeaux', date: '15/12/2026', today: TODAY }))
    const entete = lignes[4].join('|')
    assert.ok(!/prix|€|montant|total/i.test(entete), 'pas de colonne prix')
    const tout = JSON.stringify(lignes)
    assert.ok(!/prix|€/i.test(tout))
    for (const p of ['77.77', '12.34', '5.55', '77,77', '12,34', '5,55']) assert.ok(!tout.includes(p), `valeur ${p}`)
    assert.equal(lignes[4].length, 8)
  })

  test('liste vide : en-têtes seulement ; date par défaut = aujourd’hui', async () => {
    const { lignes } = await lire(generateReclamationsXlsxBlob([], { supplierName: 'Toko', today: TODAY }))
    assert.deepEqual(lignes[1], ['Établi le', '15/12/2026'])
    assert.deepEqual(lignes[2], ['Nombre de lignes', '0'])
    assert.equal(lignes.length, 5)
  })

  test('ne modifie pas la liste reçue', () => {
    const entree = claims()
    const copie = entree.map((c) => c.id)
    generateReclamationsXlsxBlob(entree, { supplierName: 'X', today: TODAY })
    assert.deepEqual(entree.map((c) => c.id), copie)
  })
})

/* ------------------------------------------------------------------ */
/* Étape 2 : facture suivante du même fournisseur                      */
/* ------------------------------------------------------------------ */

// Une ligne de travail du plan de travail (voir workspaceAdapters.js).
let seqLigne = 0
function ligne(over = {}) {
  const idx = seqLigne
  seqLigne += 1
  return {
    idx,
    blDocId: 'doc-suivant',
    cip: '',
    label: `PRODUIT SANS RAPPORT ${idx}`,
    med: null,
    code: null,
    qty: 1,
    eur: 2,
    // Un statut qui existe vraiment dans l'appli (auto | seen | warning | error |
    // validated | manual | excluded) : « validated » = produit Médiciel confirmé.
    status: 'validated',
    ...over,
  }
}

const REFS = { refByDocId: { 'doc-suivant': 'F-2002' }, currentRefs: ['F-2002'] }

// Le rapprochement d'UNE réclamation avec les lignes données.
function rapprocher(claimOver, lignes, options = REFS) {
  return suggestMatches([claim(claimOver)], lignes, options)[0]
}

describe('suggestMatches : les trois critères', () => {
  test('par code Médiciel (espaces autour ignorés), même si le libellé diffère', () => {
    const r = rapprocher({ code_mediciel: '12345' }, [ligne({ code: ' 12345 ', label: 'AUTRE NOM SUR LE BL', qty: 3 })])
    assert.equal(r.matches.length, 1)
    assert.equal(r.matches[0].by, 'code')
    assert.equal(r.matches[0].qty, 3)
    assert.equal(r.qtyFound, 3)
  })

  test('par CIP : chiffres seulement, espaces et séparateurs ignorés', () => {
    const r = rapprocher({ cip: '3400 9300 12345' }, [ligne({ cip: '3400930012345' })])
    assert.equal(r.matches[0].by, 'cip')
    const r2 = rapprocher({ cip: '3400930012345' }, [ligne({ cip: '3400-9300-12345' })])
    assert.equal(r2.matches[0].by, 'cip')
  })

  test('par libellé : même désignation malgré casse, accents, ponctuation, espaces', () => {
    const r = rapprocher({ designation: 'Doliprané 1000 mg cpr B/8' }, [ligne({ label: 'DOLIPRANE  1000 MG CPR B/8.' })])
    assert.equal(r.matches.length, 1)
    assert.equal(r.matches[0].by, 'libelle')
    assert.equal(r.matches[0].label, 'DOLIPRANE  1000 MG CPR B/8.')
  })

  test('par libellé : la désignation Médiciel de la ligne compte aussi', () => {
    const r = rapprocher(
      { designation: 'DOLIPRANE 1000 MG CPR B/8' },
      [ligne({ label: 'DOLIPRANE 1G COMPRIMES 8', med: 'Doliprane 1000 mg cpr B/8' })],
    )
    assert.equal(r.matches.length, 1)
    assert.equal(r.matches[0].by, 'libelle')
    // On montre ce que dit le BL, pas le nom du catalogue.
    assert.equal(r.matches[0].label, 'DOLIPRANE 1G COMPRIMES 8')
  })

  test('priorité code > cip > libellé : une ligne ne compte qu’une fois', () => {
    const base = { code_mediciel: '777', cip: '3400930000001', designation: 'PRODUIT X B/10' }
    const toutes = ligne({ code: '777', cip: '3400930000001', label: 'PRODUIT X B/10', qty: 2 })
    const r = rapprocher(base, [toutes])
    assert.equal(r.matches.length, 1)
    assert.equal(r.matches[0].by, 'code')
    assert.equal(r.qtyFound, 2, 'comptée une seule fois')

    const cipEtLibelle = ligne({ code: '999', cip: '3400930000001', label: 'PRODUIT X B/10', qty: 4 })
    const r2 = rapprocher(base, [cipEtLibelle])
    assert.equal(r2.matches.length, 1)
    assert.equal(r2.matches[0].by, 'cip')
    assert.equal(r2.qtyFound, 4)
  })

  test('chaque ligne garde son propre critère', () => {
    const base = { code_mediciel: '777', cip: '3400930000001', designation: 'PRODUIT X B/10' }
    const r = rapprocher(base, [
      ligne({ code: '777', qty: 1 }),
      ligne({ cip: '3400930000001', qty: 1 }),
      ligne({ label: 'produit x b/10', qty: 1 }),
    ])
    assert.deepEqual(r.matches.map((m) => m.by), ['code', 'cip', 'libelle'])
    assert.equal(r.qtyFound, 3)
  })

  test('informations d’un rapprochement : numéro de ligne, libellé, quantité, facture', () => {
    const l = ligne({ idx: 42, label: 'PRODUIT Z', code: '55', qty: 6, blDocId: 'doc-b' })
    const r = rapprocher(
      { code_mediciel: '55' },
      [l],
      { refByDocId: { 'doc-b': ' F-3003 ' }, currentRefs: ['F-2002'] },
    )
    assert.deepEqual(r.matches[0], { lineIdx: 42, label: 'PRODUIT Z', qty: 6, by: 'code', blReference: 'F-3003' })
  })

  test('sans idx : la position dans la liste sert de numéro de ligne', () => {
    const l = { label: 'PRODUIT Z', code: '55', qty: 1, status: 'validated' }
    const r = rapprocher({ code_mediciel: '55' }, [ligne(), l])
    assert.equal(r.matches[0].lineIdx, 1)
  })
})

describe('suggestMatches : jamais de rapprochement flou', () => {
  const cas = [
    ['dosage différent (50MG / 15MG)', 'ALEPSAL 50MG', 'ALEPSAL 15MG'],
    ['dosage avec espace (50 MG / 15 MG)', 'ALEPSAL 50 MG CPR', 'ALEPSAL 15 MG CPR'],
    ['conditionnement différent (B/30 / B/28)', 'ATACAND 8MG B/30', 'ATACAND 8MG B/28'],
    ['même marque, dosage différent', 'DOLIPRANE 500 MG CPR B/16', 'DOLIPRANE 1000 MG CPR B/8'],
    ['virgule décimale / entier (1,5 / 15)', 'LEVOTHYROX 1,5', 'LEVOTHYROX 15'],
    ['nom incomplet (début du nom seulement)', 'ALEPSAL', 'ALEPSAL 50MG'],
    ['nom plus long (suite de mots en plus)', 'AMOXICILLINE 500 MG', 'AMOXICILLINE 500 MG ACIDE CLAVULANIQUE'],
    ['même marque, forme différente', 'EFFERALGAN 500 MG CPR', 'EFFERALGAN 500 MG SIROP'],
  ]
  for (const [nom, reclame, surBl] of cas) {
    test(nom, () => {
      assert.deepEqual(rapprocher({ designation: reclame }, [ligne({ label: surBl })]).matches, [])
      assert.deepEqual(rapprocher({ designation: surBl }, [ligne({ label: reclame })]).matches, [])
      // Ni par la désignation Médiciel de la ligne.
      assert.deepEqual(rapprocher({ designation: reclame }, [ligne({ med: surBl })]).matches, [])
    })
  }

  test('CIP différent d’un seul chiffre : pas de rapprochement', () => {
    assert.deepEqual(rapprocher({ cip: '3400930012345' }, [ligne({ cip: '3400930012346' })]).matches, [])
    // CIP 7 chiffres contre CIP 13 chiffres : pas de coupe-et-compare.
    assert.deepEqual(rapprocher({ cip: '3400930' }, [ligne({ cip: '3400930012345' })]).matches, [])
  })

  test('code différent : pas de rapprochement', () => {
    assert.deepEqual(rapprocher({ code_mediciel: '12345' }, [ligne({ code: '123456' })]).matches, [])
    assert.deepEqual(rapprocher({ code_mediciel: '12345' }, [ligne({ code: '1234' })]).matches, [])
  })

  test('identifiants et libellé vides : jamais de rapprochement « vide contre vide »', () => {
    const r = rapprocher(
      { code_mediciel: '', cip: '', designation: '' },
      [ligne({ code: '', cip: '', label: '', med: null }), ligne({ code: null, cip: null, label: '', med: '' })],
    )
    assert.deepEqual(r.matches, [])
    // Un CIP sans aucun chiffre vaut « pas de CIP ».
    assert.deepEqual(rapprocher({ cip: 'N/A' }, [ligne({ cip: '-' })]).matches, [])
    // Un libellé fait seulement de ponctuation vaut « pas de libellé ».
    assert.deepEqual(rapprocher({ designation: '---' }, [ligne({ label: '...' })]).matches, [])
    // Code nul des deux côtés (réclamation sans code, ligne non appariée).
    assert.deepEqual(rapprocher({ code_mediciel: null }, [ligne({ code: null })]).matches, [])
  })
})

describe('suggestMatches : lignes à ignorer', () => {
  test('les lignes exclues ne sont jamais rapprochées ; les lignes confirmées le sont', () => {
    const r = rapprocher({ code_mediciel: '9' }, [
      ligne({ code: '9', status: 'excluded', qty: 5 }),
      ligne({ code: '9', status: 'validated', qty: 1 }),
      ligne({ code: '9', status: 'manual', qty: 1 }),
    ])
    assert.equal(r.matches.length, 2)
    assert.equal(r.qtyFound, 2)
  })

  test('code Médiciel d’une simple PROPOSITION (warning, auto, seen, erreur, statut absent) : jamais « même code »', () => {
    for (const status of ['warning', 'auto', 'seen', 'error', undefined, 'ok']) {
      const r = rapprocher({ code_mediciel: '1234', type: 'livre_non_facture', quantite: 1 }, [
        ligne({ code: '1234', status, label: 'DOLIPRANE 500MG B/16', qty: 1 }),
      ])
      assert.deepEqual(r.matches, [], `statut ${String(status)} : pas de rapprochement par code`)
      assert.equal(preselectSuggestion(r), false, `statut ${String(status)} : pas de pré-coche`)
    }
  })

  test('désignation Médiciel d’une proposition : ne compte pas non plus (seul le libellé du BL compte)', () => {
    for (const status of ['warning', 'auto', 'seen']) {
      const r = rapprocher({ designation: 'ALEPSAL 50MG COMP B/30' }, [
        ligne({ label: 'ALEPSAL 15MG COMP B/30', med: 'ALEPSAL 50MG COMP B/30', status }),
      ])
      assert.deepEqual(r.matches, [], `statut ${String(status)}`)
    }
    // Confirmée par la chargée : la désignation Médiciel compte.
    for (const status of ['validated', 'manual']) {
      const r = rapprocher({ designation: 'ALEPSAL 50MG COMP B/30' }, [
        ligne({ label: 'ALEPSAL 50 COMPRIMES', med: 'ALEPSAL 50MG COMP B/30', status }),
      ])
      assert.equal(r.matches.length, 1, `statut ${String(status)}`)
      assert.equal(r.matches[0].by, 'libelle')
    }
  })

  test('cas réel ALEPSAL : facturé non livré « 50MG » (code 3002229), BL « 15MG » proposé comme 50MG (warning) : ni rapprochement ni alerte de double facturation', () => {
    const l = ligne({ label: 'ALEPSAL 15MG COMP B/30', med: 'ALEPSAL 50MG COMP B/30', code: '3002229', status: 'warning', qty: 2 })
    const facture = rapprocher({ type: 'facture_non_livre', designation: 'ALEPSAL 50MG COMP B/30', code_mediciel: '3002229' }, [l])
    assert.deepEqual(facture.matches, [])
    assert.equal(facture.refacture, false)
    const livre = rapprocher({ type: 'livre_non_facture', quantite: 2, designation: 'ALEPSAL 50MG COMP B/30', code_mediciel: '3002229' }, [l])
    assert.deepEqual(livre.matches, [])
    assert.equal(preselectSuggestion(livre), false)
  })

  test('CIP et libellé imprimés sur le BL servent même si le produit Médiciel n’est pas confirmé', () => {
    for (const status of ['warning', 'auto', 'seen']) {
      const parCip = rapprocher({ cip: '3400930012345' }, [ligne({ cip: '3400930012345', status, code: '1' })])
      assert.equal(parCip.matches[0]?.by, 'cip', `statut ${String(status)}`)
      const parLibelle = rapprocher({ designation: 'PRODUIT X B/10' }, [ligne({ label: 'PRODUIT X B/10', status })])
      assert.equal(parLibelle.matches[0]?.by, 'libelle', `statut ${String(status)}`)
    }
  })

  test('le numéro de ligne reste celui du plan de travail même si une ligne exclue précède', () => {
    const r = rapprocher({ code_mediciel: '9' }, [
      ligne({ idx: 0, code: '1', status: 'excluded' }),
      ligne({ idx: 1, code: '9' }),
    ])
    assert.deepEqual(r.matches.map((m) => m.lineIdx), [1])
  })

  test('la facture d’origine de la réclamation est écartée (casse et espaces ignorés)', () => {
    const origine = ligne({ code: '9', blDocId: 'doc-origine', qty: 2 })
    const suivante = ligne({ code: '9', blDocId: 'doc-suivante', qty: 2 })
    const options = { refByDocId: { 'doc-origine': ' f - 1001 ', 'doc-suivante': 'F-2002' }, currentRefs: [] }
    const r = rapprocher({ code_mediciel: '9', bl_reference: 'F-1001' }, [origine, suivante], options)
    assert.deepEqual(r.matches.map((m) => m.lineIdx), [suivante.idx])
    assert.equal(r.qtyFound, 2)
    // Même chose si c'est la réclamation qui est écrite en minuscules, avec des espaces.
    const r2 = rapprocher({ code_mediciel: '9', bl_reference: '  f-10 01 ' }, [origine, suivante], options)
    assert.deepEqual(r2.matches.map((m) => m.lineIdx), [suivante.idx])
  })

  test('une facture voisine (autre numéro) n’est pas écartée', () => {
    const l = ligne({ code: '9', blDocId: 'd' })
    const r = rapprocher({ code_mediciel: '9', bl_reference: 'F-1001' }, [l], { refByDocId: { d: 'F-10010' }, currentRefs: [] })
    assert.equal(r.matches.length, 1)
  })

  test('sans refByDocId, la première référence en cours sert (livraison à un seul BL)', () => {
    const l = ligne({ code: '9', blDocId: 'inconnu' })
    const origine = rapprocher({ code_mediciel: '9', bl_reference: 'F-1001' }, [l], { currentRefs: ['f-1001'] })
    assert.deepEqual(origine.matches, [])
    const suivante = rapprocher({ code_mediciel: '9', bl_reference: 'F-1001' }, [l], { currentRefs: ['F-2002', 'F-1001'] })
    assert.equal(suivante.matches.length, 1)
    assert.equal(suivante.matches[0].blReference, 'F-2002')
  })

  test('référence introuvable : on ne devine pas, la ligne reste rapprochable', () => {
    const l = ligne({ code: '9', blDocId: 'inconnu' })
    for (const options of [undefined, null, {}, { refByDocId: {}, currentRefs: [] }, { refByDocId: null, currentRefs: null }]) {
      const r = suggestMatches([claim({ code_mediciel: '9', bl_reference: 'F-1001' })], [l], options)[0]
      assert.equal(r.matches.length, 1)
      assert.equal(r.matches[0].blReference, '')
    }
  })

  test('un blDocId qui ressemble à une propriété d’objet n’est pas pris pour une référence', () => {
    const l = ligne({ code: '9', blDocId: 'constructor' })
    const r = rapprocher({ code_mediciel: '9', bl_reference: 'F-1001' }, [l], { refByDocId: {}, currentRefs: ['F-2002'] })
    assert.equal(r.matches[0].blReference, 'F-2002')
  })

  test('deux BL dans la même livraison : chacun avec sa référence', () => {
    const a = ligne({ code: '9', blDocId: 'a', qty: 1 })
    const b = ligne({ code: '9', blDocId: 'b', qty: 1 })
    const options = { refByDocId: { a: 'F-1001', b: 'F-2002' }, currentRefs: ['F-1001', 'F-2002'] }
    const r = rapprocher({ code_mediciel: '9', bl_reference: 'F-1001' }, [a, b], options)
    assert.deepEqual(r.matches.map((m) => m.blReference), ['F-2002'])
  })
})

describe('suggestMatches : quantités, partiel, refacturation', () => {
  test('plusieurs lignes du même produit : les quantités s’additionnent', () => {
    const r = rapprocher({ code_mediciel: '9', quantite: 5 }, [ligne({ code: '9', qty: 3 }), ligne({ code: '9', qty: 2 })])
    assert.equal(r.matches.length, 2)
    assert.equal(r.qtyFound, 5)
    assert.equal(r.partial, false)
  })

  test('partiel : moins que la quantité réclamée', () => {
    const r = rapprocher({ code_mediciel: '9', quantite: 2 }, [ligne({ code: '9', qty: 1 })])
    assert.equal(r.qtyFound, 1)
    assert.equal(r.partial, true)
    const plusieurs = rapprocher({ code_mediciel: '9', quantite: 5 }, [ligne({ code: '9', qty: 1 }), ligne({ code: '9', qty: 3 })])
    assert.equal(plusieurs.qtyFound, 4)
    assert.equal(plusieurs.partial, true)
  })

  test('pas partiel : quantité égale, supérieure, ou rien trouvé', () => {
    assert.equal(rapprocher({ code_mediciel: '9', quantite: 2 }, [ligne({ code: '9', qty: 2 })]).partial, false)
    assert.equal(rapprocher({ code_mediciel: '9', quantite: 2 }, [ligne({ code: '9', qty: 7 })]).partial, false)
    const rien = rapprocher({ code_mediciel: '9', quantite: 2 }, [ligne({ code: '8', qty: 7 })])
    assert.equal(rien.qtyFound, 0)
    assert.equal(rien.partial, false)
  })

  test('quantité absente, NaN, illisible, nulle ou négative : rapprochée mais comptée 0', () => {
    for (const qty of [undefined, null, '', NaN, 'abc', 0, -2, Infinity]) {
      const r = rapprocher({ code_mediciel: '9', quantite: 2 }, [ligne({ code: '9', qty })])
      assert.equal(r.matches.length, 1, `qty ${String(qty)} : toujours rapprochée`)
      assert.equal(r.matches[0].qty, 0)
      assert.equal(r.qtyFound, 0)
      assert.equal(r.partial, false, 'une quantité inconnue n’est pas « partielle »')
    }
  })

  test('une quantité inconnue ne gâche pas les autres lignes', () => {
    const r = rapprocher({ code_mediciel: '9', quantite: 3 }, [ligne({ code: '9', qty: NaN }), ligne({ code: '9', qty: 2 })])
    assert.equal(r.qtyFound, 2)
    assert.equal(r.partial, true)
  })

  test('quantités écrites en texte (« 2 », « 1,5 ») et décimales sans bruit de flottants', () => {
    const r = rapprocher({ code_mediciel: '9', quantite: 3 }, [ligne({ code: '9', qty: '2' }), ligne({ code: '9', qty: '1,5' })])
    assert.equal(r.qtyFound, 3.5)
    const flottants = rapprocher({ code_mediciel: '9', quantite: 0.3 }, [ligne({ code: '9', qty: 0.1 }), ligne({ code: '9', qty: 0.2 })])
    assert.equal(flottants.qtyFound, 0.3)
    assert.equal(flottants.partial, false)
  })

  test('quantité réclamée illisible (donnée abîmée) : jamais « partiel », sans planter', () => {
    for (const quantite of [null, undefined, 'abc', NaN, 0]) {
      const r = rapprocher({ code_mediciel: '9', quantite }, [ligne({ code: '9', qty: 1 })])
      assert.equal(r.partial, false)
      assert.equal(r.qtyFound, 1)
    }
  })

  test('refacture : seulement pour un facturé non livré retrouvé sur la facture', () => {
    const l = ligne({ code: '9', qty: 2 })
    const facture = rapprocher({ type: 'facture_non_livre', code_mediciel: '9' }, [l])
    assert.equal(facture.refacture, true)
    assert.equal(facture.matches.length, 1)
    // Un livré non facturé retrouvé, c'est le but : pas de risque de double facturation.
    assert.equal(rapprocher({ type: 'livre_non_facture', code_mediciel: '9' }, [l]).refacture, false)
    // Facturé non livré absent de la facture : rien à signaler.
    assert.equal(rapprocher({ type: 'facture_non_livre', code_mediciel: '8' }, [l]).refacture, false)
    // Type inconnu : jamais d'avertissement inventé.
    assert.equal(rapprocher({ type: 'autre', code_mediciel: '9' }, [l]).refacture, false)
  })

  test('refacture même quand la quantité de la ligne est inconnue ou nulle (le produit est bien revenu)', () => {
    const r = rapprocher({ type: 'facture_non_livre', code_mediciel: '9' }, [ligne({ code: '9', qty: NaN })])
    assert.equal(r.refacture, true)
    assert.equal(r.qtyFound, 0)
  })

  test('refacture : la facture d’origine ne compte pas (c’est là qu’il a été facturé la 1re fois)', () => {
    const l = ligne({ code: '9', blDocId: 'o' })
    const r = rapprocher({ type: 'facture_non_livre', code_mediciel: '9', bl_reference: 'F-1001' }, [l], {
      refByDocId: { o: 'F-1001' },
      currentRefs: [],
    })
    assert.equal(r.refacture, false)
  })
})

describe('suggestMatches : forme du résultat', () => {
  test('un élément par réclamation, dans l’ordre, avec la réclamation elle-même', () => {
    const a = claim({ code_mediciel: '1' })
    const b = claim({ code_mediciel: '2', type: 'livre_non_facture' })
    const c = claim({ code_mediciel: '3' })
    const r = suggestMatches([a, b, c], [ligne({ code: '2' })], REFS)
    assert.equal(r.length, 3)
    assert.equal(r[0].claim, a)
    assert.equal(r[1].claim, b)
    assert.equal(r[2].claim, c)
    assert.deepEqual(r.map((x) => x.matches.length), [0, 1, 0])
    assert.deepEqual(Object.keys(r[0]).sort(), ['claim', 'matches', 'partial', 'qtyFound', 'refacture'])
  })

  test('chaque réclamation est rapprochée indépendamment (les lignes peuvent servir à plusieurs)', () => {
    // Deux réclamations du même produit voient la même ligne : c'est l'écran
    // qui doit le faire remarquer, la logique ne répartit pas les unités.
    const r = suggestMatches(
      [claim({ code_mediciel: '9', type: 'livre_non_facture', quantite: 2 }), claim({ code_mediciel: '9', type: 'livre_non_facture', quantite: 2 })],
      [ligne({ code: '9', qty: 2 })],
      REFS,
    )
    assert.deepEqual(r.map((x) => x.qtyFound), [2, 2])
  })

  test('entrées vides ou absentes : liste vide, sans planter', () => {
    assert.deepEqual(suggestMatches([], [ligne()], REFS), [])
    assert.deepEqual(suggestMatches(null, null), [])
    assert.deepEqual(suggestMatches(undefined, undefined, undefined), [])
    const sansLigne = suggestMatches([claim({ code_mediciel: '9' })], null, REFS)
    assert.equal(sansLigne.length, 1)
    assert.deepEqual(sansLigne[0].matches, [])
    assert.equal(sansLigne[0].qtyFound, 0)
    // Éléments nuls dans les listes : ignorés.
    const r = suggestMatches([null, claim({ code_mediciel: '9' })], [null, undefined, ligne({ code: '9' })], REFS)
    assert.equal(r.length, 1)
    assert.equal(r[0].matches.length, 1)
  })

  test('ne modifie ni les réclamations ni les lignes', () => {
    const claims = [claim({ code_mediciel: '9', designation: 'Désignation Éé' })]
    const lines = [ligne({ code: '9', label: 'Libellé' })]
    const avant = JSON.stringify([claims, lines])
    suggestMatches(claims, lines, REFS)
    assert.equal(JSON.stringify([claims, lines]), avant)
  })
})

describe('preselectSuggestion', () => {
  // Un résultat de suggestMatches pour un livré non facturé de 2 unités.
  const livre = (lignes, over = {}) =>
    rapprocher({ type: 'livre_non_facture', quantite: 2, code_mediciel: '9', cip: '3400930000001', designation: 'PRODUIT X B/10', ...over }, lignes)

  test('livré non facturé retrouvé par son code, quantité complète : pré-coché', () => {
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: 2 })])), true)
  })

  test('retrouvé par son CIP, quantité complète : pré-coché', () => {
    assert.equal(preselectSuggestion(livre([ligne({ cip: '3400930000001', qty: 2 })])), true)
  })

  test('quantité supérieure à la réclamation : pré-coché', () => {
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: 6 })])), true)
  })

  test('quantité complète en plusieurs lignes : pré-coché', () => {
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: 1 }), ligne({ code: '9', qty: 1 })])), true)
  })

  test('libellé seul : jamais pré-coché', () => {
    const r = livre([ligne({ label: 'PRODUIT X B/10', qty: 2 })], { code_mediciel: null, cip: null })
    assert.equal(r.matches[0].by, 'libelle')
    assert.equal(preselectSuggestion(r), false)
  })

  test('code ou CIP sur une ligne, libellé sur l’autre, quantité complète : pré-coché (au moins un identifiant)', () => {
    const r = livre([ligne({ code: '9', qty: 1 }), ligne({ label: 'PRODUIT X B/10', qty: 1 })])
    assert.deepEqual(r.matches.map((m) => m.by), ['code', 'libelle'])
    assert.equal(preselectSuggestion(r), true)
  })

  test('quantité partielle : jamais pré-coché', () => {
    const r = livre([ligne({ code: '9', qty: 1 })])
    assert.equal(r.partial, true)
    assert.equal(preselectSuggestion(r), false)
  })

  test('rien trouvé, ou quantité de la ligne inconnue : pas pré-coché', () => {
    assert.equal(preselectSuggestion(livre([ligne({ code: '8', qty: 2 })])), false)
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: NaN })])), false)
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: undefined })])), false)
  })

  test('facturé non livré : jamais pré-coché (« Reçu » se coche à la main au déballage)', () => {
    const r = rapprocher({ type: 'facture_non_livre', quantite: 2, code_mediciel: '9' }, [ligne({ code: '9', qty: 2 })])
    assert.equal(r.matches[0].by, 'code')
    assert.equal(preselectSuggestion(r), false)
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: 2 })], { type: 'autre' })), false)
  })

  test('quantité réclamée illisible ou résultat incomplet : pas pré-coché, sans planter', () => {
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: 2 })], { quantite: 'abc' })), false)
    assert.equal(preselectSuggestion(null), false)
    assert.equal(preselectSuggestion(undefined), false)
    assert.equal(preselectSuggestion({}), false)
    assert.equal(preselectSuggestion({ claim: claim({ type: 'livre_non_facture' }) }), false)
  })

  test('bon de commande chargé : les unités commandées ne régularisent rien (pas de pré-coche)', () => {
    // 2 manquants réclamés ; la pharmacie en a recommandé 2, la facture en porte 2.
    const recommande = livre([ligne({ code: '9', qty: 2, hasOrderDoc: true, qtyCommandee: 2 })])
    assert.equal(recommande.qtyFound, 2)
    assert.equal(recommande.matches[0].commande, 2)
    assert.equal(preselectSuggestion(recommande), false)
    // Facturé plus que commandé : seul l'excédent compte.
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: 3, hasOrderDoc: true, qtyCommandee: 2 })])), false)
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: 4, hasOrderDoc: true, qtyCommandee: 2 })])), true)
    // Rien commandé : tout ce qui est facturé compte.
    assert.equal(preselectSuggestion(livre([ligne({ code: '9', qty: 2, hasOrderDoc: true, qtyCommandee: 0 })])), true)
  })

  test('sans bon de commande (ou quantité commandée inconnue) : comme avant, aucun champ en plus', () => {
    const sans = livre([ligne({ code: '9', qty: 2 })])
    assert.equal('commande' in sans.matches[0], false)
    assert.equal(preselectSuggestion(sans), true)
    for (const over of [{ hasOrderDoc: false, qtyCommandee: 2 }, { hasOrderDoc: true, qtyCommandee: null }, { hasOrderDoc: true, qtyCommandee: 'abc' }]) {
      const r = livre([ligne({ code: '9', qty: 2, ...over })])
      assert.equal('commande' in r.matches[0], false)
      assert.equal(preselectSuggestion(r), true)
    }
  })

  test('la facture d’origine n’alimente pas la suggestion', () => {
    const l = ligne({ code: '9', qty: 2, blDocId: 'o' })
    const r = rapprocher({ type: 'livre_non_facture', quantite: 2, code_mediciel: '9', bl_reference: 'F-1001' }, [l], {
      refByDocId: { o: 'F-1001' },
      currentRefs: [],
    })
    assert.equal(preselectSuggestion(r), false)
  })
})

describe('buildRegleEvent', () => {
  const trouve = (over = {}, lignes = [ligne({ code: '9', qty: 2 })]) =>
    rapprocher({ type: 'livre_non_facture', quantite: 3, code_mediciel: '9', ...over }, lignes)

  test('mode « facture » : retrouvé sur la facture, quantité retrouvée', () => {
    const m = trouve()
    const e = buildRegleEvent(m, { blReference: 'F-2002', saisiPar: 'Awa', mode: 'facture' })
    assert.equal(e.reclamationId, m.claim.id)
    assert.deepEqual(e.payload, {
      event: 'regle',
      bl_reference: 'F-2002',
      quantite: 2,
      note: 'Retrouvé sur la facture N° F-2002 (suggestion confirmée)',
      saisi_par: 'Awa',
    })
  })

  test('mode « facture » : quantité retrouvée inconnue → null (pas celle de la réclamation)', () => {
    const e = buildRegleEvent(trouve({}, [ligne({ code: '9', qty: NaN })]), { blReference: 'F-2002', mode: 'facture' })
    assert.equal(e.payload.quantite, null)
    const rien = buildRegleEvent(trouve({}, []), { blReference: 'F-2002', mode: 'facture' })
    assert.equal(rien.payload.quantite, null)
  })

  test('mode « recu » : coché au déballage, quantité de la réclamation', () => {
    const m = rapprocher({ type: 'facture_non_livre', quantite: 4, code_mediciel: '9' }, [])
    const e = buildRegleEvent(m, { blReference: 'F-2002', saisiPar: 'Awa', mode: 'recu' })
    assert.equal(e.reclamationId, m.claim.id)
    assert.deepEqual(e.payload, {
      event: 'regle',
      bl_reference: 'F-2002',
      quantite: 4,
      note: 'Reçu à la livraison de la facture N° F-2002 (coché au déballage)',
      saisi_par: 'Awa',
    })
  })

  test('mode « recu » : la quantité est celle de la réclamation même si la ligne est retrouvée (refacture)', () => {
    const m = rapprocher({ type: 'facture_non_livre', quantite: 4, code_mediciel: '9' }, [ligne({ code: '9', qty: 1 })])
    assert.equal(m.qtyFound, 1)
    assert.equal(buildRegleEvent(m, { blReference: 'F-2002', mode: 'recu' }).payload.quantite, 4)
  })

  test('référence et nom : rognés ; vides → null ; note sans numéro si pas de référence', () => {
    const m = trouve()
    const e = buildRegleEvent(m, { blReference: '  F-2002  ', saisiPar: '   ', mode: 'facture' })
    assert.equal(e.payload.bl_reference, 'F-2002')
    assert.equal(e.payload.saisi_par, null)
    for (const blReference of ['', '   ', null, undefined]) {
      const sans = buildRegleEvent(m, { blReference, mode: 'facture' })
      assert.equal(sans.payload.bl_reference, null)
      assert.equal(sans.payload.saisi_par, null)
      assert.equal(sans.payload.note, 'Retrouvé sur la facture (suggestion confirmée)')
    }
    assert.equal(buildRegleEvent(m, { mode: 'recu' }).payload.note, 'Reçu à la livraison de la facture (coché au déballage)')
  })

  test('longueurs : référence ≤ 200, note ≤ 1000, nom ≤ 100 (limites de la base)', () => {
    const m = trouve()
    for (const mode of ['facture', 'recu']) {
      const e = buildRegleEvent(m, { blReference: `F-${'9'.repeat(500)}`, saisiPar: 'A'.repeat(300), mode })
      assert.equal(e.payload.bl_reference.length, 200)
      assert.ok(e.payload.note.length <= 1000)
      assert.ok(e.payload.note.endsWith(mode === 'facture' ? '(suggestion confirmée)' : '(coché au déballage)'))
      assert.equal(e.payload.saisi_par.length, 100)
    }
  })

  test('mode « facture » : jamais plus que la réclamation (ligne de facture de 20 pour 1 réclamée → 1)', () => {
    const m = trouve({ quantite: 1 }, [ligne({ code: '9', qty: 20 })])
    assert.equal(m.qtyFound, 20)
    assert.equal(buildRegleEvent(m, { blReference: 'F-2002', mode: 'facture' }).payload.quantite, 1)
    // Retrouvé exactement, ou moins que réclamé : la quantité retrouvée.
    assert.equal(buildRegleEvent(trouve({ quantite: 3 }, [ligne({ code: '9', qty: 3 })]), { blReference: 'F', mode: 'facture' }).payload.quantite, 3)
    assert.equal(buildRegleEvent(trouve({ quantite: 3 }, [ligne({ code: '9', qty: 2 })]), { blReference: 'F', mode: 'facture' }).payload.quantite, 2)
  })

  test('quantité hors bornes de la base → null plutôt qu’une valeur refusée', () => {
    // Quantité réclamée illisible : rien ne borne la quantité retrouvée.
    const m = trouve({ quantite: 'abc' }, [ligne({ code: '9', qty: 250000 })])
    assert.equal(m.qtyFound, 250000)
    assert.equal(buildRegleEvent(m, { blReference: 'F', mode: 'facture' }).payload.quantite, null)
  })

  test('mode « recu » + produit revenu sur la facture : la note garde l’avertissement de double facturation', () => {
    const m = rapprocher({ type: 'facture_non_livre', quantite: 2, code_mediciel: '9' }, [ligne({ code: '9', qty: 2 })])
    assert.equal(m.refacture, true)
    const { payload } = buildRegleEvent(m, { blReference: 'F-2002', mode: 'recu' })
    assert.ok(payload.note.startsWith('Reçu à la livraison de la facture N° F-2002 (coché au déballage)'))
    assert.match(payload.note, /double facturation/)
    assert.match(payload.note, /à vérifier/)
    assert.ok(payload.note.length <= 1000)
    // Sans produit revenu sur la facture : note inchangée.
    const sans = rapprocher({ type: 'facture_non_livre', quantite: 2, code_mediciel: '9' }, [])
    assert.equal(buildRegleEvent(sans, { blReference: 'F-2002', mode: 'recu' }).payload.note, 'Reçu à la livraison de la facture N° F-2002 (coché au déballage)')
    // Même avec une très longue référence : la note reste dans la limite de la base.
    const longue = buildRegleEvent(m, { blReference: 'F'.repeat(999), mode: 'recu' }).payload
    assert.ok(longue.note.length <= 1000)
    assert.deepEqual(buildEventRows([m.claim.id], longue).errors, [])
  })

  test('l’événement est accepté tel quel par buildEventRows (même contrôle que addEvent)', () => {
    const m = trouve()
    for (const mode of ['facture', 'recu']) {
      const { reclamationId, payload } = buildRegleEvent(m, { blReference: 'F-2002', saisiPar: 'Awa', mode })
      const { rows, errors } = buildEventRows([reclamationId], payload)
      assert.deepEqual(errors, [])
      assert.equal(rows.length, 1)
      assert.equal(rows[0].reclamation_id, m.claim.id)
      assert.equal(rows[0].event, 'regle')
    }
    // Même avec des valeurs tronquées / sans référence ni quantité.
    const extremes = buildRegleEvent(trouve({}, []), { blReference: 'X'.repeat(999), saisiPar: 'Y'.repeat(999), mode: 'facture' })
    assert.deepEqual(buildEventRows([extremes.reclamationId], extremes.payload).errors, [])
  })

  test('mode inconnu ou absent : erreur claire plutôt qu’une note fausse', () => {
    const m = trouve()
    assert.throws(() => buildRegleEvent(m, { blReference: 'F', mode: 'autre' }), /mode/i)
    assert.throws(() => buildRegleEvent(m, { blReference: 'F' }), /mode/i)
    assert.throws(() => buildRegleEvent(m), /mode/i)
  })

  test('résultat de rapprochement sans réclamation : id null (addEvent le refusera proprement), sans planter', () => {
    const e = buildRegleEvent({}, { blReference: 'F', mode: 'recu' })
    assert.equal(e.reclamationId, null)
    assert.equal(e.payload.quantite, null)
    assert.ok(buildEventRows([e.reclamationId], e.payload).errors.length > 0)
  })

  test('ne modifie pas le résultat reçu', () => {
    const m = trouve()
    const avant = JSON.stringify(m)
    buildRegleEvent(m, { blReference: 'F-2002', saisiPar: 'Awa', mode: 'facture' })
    assert.equal(JSON.stringify(m), avant)
  })
})

describe('activeClaimsForSupplier', () => {
  test('seulement les réclamations actives du fournisseur (ouvertes et à vérifier)', () => {
    const ouverte = claim({ statut: 'ouverte' })
    const averifier = claim({ statut: 'a_verifier' })
    const reglee = claim({ statut: 'reglee' })
    const annulee = claim({ statut: 'annulee' })
    const autre = claim({ supplier_name: 'Toko Pharma' })
    const r = activeClaimsForSupplier([ouverte, averifier, reglee, annulee, autre], 'Champeaux')
    assert.deepEqual(r.map((c) => c.id).sort(), [ouverte.id, averifier.id].sort())
  })

  test('nom du fournisseur comparé sans casse, sans accents, espaces réduits', () => {
    const a = claim({ supplier_name: 'PHARMACIE DE CHAMPEAUX' })
    const b = claim({ supplier_name: 'Pharmacie de  Champeaux ' })
    const c = claim({ supplier_name: 'Pharmacie de Champeaux' })
    const accent = claim({ supplier_name: 'Pharmacie Rhône' })
    const r = activeClaimsForSupplier([a, b, c, accent], 'pharmacie de champeaux')
    assert.equal(r.length, 3)
    assert.deepEqual(activeClaimsForSupplier([accent], 'PHARMACIE RHONE').map((x) => x.id), [accent.id])
    assert.deepEqual(activeClaimsForSupplier([accent], '  pharmacie   rhône ').map((x) => x.id), [accent.id])
  })

  test('un nom proche n’est pas le même fournisseur', () => {
    const c = claim({ supplier_name: 'Champeaux Sud' })
    assert.deepEqual(activeClaimsForSupplier([c], 'Champeaux'), [])
  })

  test('ordre : livrés non facturés d’abord, puis facturés non livrés ; les plus anciennes d’abord', () => {
    const f1 = claim({ type: 'facture_non_livre', date_constat: '2026-12-01' })
    const f2 = claim({ type: 'facture_non_livre', date_constat: '2026-11-01' })
    const l1 = claim({ type: 'livre_non_facture', date_constat: '2026-12-05' })
    const l2 = claim({ type: 'livre_non_facture', date_constat: '2026-10-20' })
    const r = activeClaimsForSupplier([f1, l1, f2, l2], 'Champeaux')
    assert.deepEqual(r.map((c) => c.id), [l2.id, l1.id, f2.id, f1.id])
  })

  test('même date : l’ordre de saisie (id) ; un type inconnu passe en dernier', () => {
    const b = claim({ type: 'livre_non_facture', date_constat: '2026-12-01' })
    const a = claim({ type: 'livre_non_facture', date_constat: '2026-12-01' })
    a.id = b.id - 1000
    const inconnu = claim({ type: 'autre', date_constat: '2020-01-01' })
    const f = claim({ type: 'facture_non_livre', date_constat: '2026-12-10' })
    const r = activeClaimsForSupplier([inconnu, f, b, a], 'Champeaux')
    assert.deepEqual(r.map((c) => c.id), [a.id, b.id, f.id, inconnu.id])
  })

  test('sans nom de fournisseur ou sans réclamation : liste vide', () => {
    const c = claim()
    assert.deepEqual(activeClaimsForSupplier([c], ''), [])
    assert.deepEqual(activeClaimsForSupplier([c], '   '), [])
    assert.deepEqual(activeClaimsForSupplier([c], null), [])
    assert.deepEqual(activeClaimsForSupplier([c], undefined), [])
    assert.deepEqual(activeClaimsForSupplier(null, 'Champeaux'), [])
    assert.deepEqual(activeClaimsForSupplier([], 'Champeaux'), [])
    assert.deepEqual(activeClaimsForSupplier([null, undefined], 'Champeaux'), [])
  })

  test('ne modifie pas la liste reçue', () => {
    const l = claim({ type: 'livre_non_facture', date_constat: '2026-12-05' })
    const f = claim({ type: 'facture_non_livre', date_constat: '2026-11-05' })
    const entree = [f, l]
    activeClaimsForSupplier(entree, 'Champeaux')
    assert.deepEqual(entree, [f, l])
  })
})

describe('otherSuppliersWithActiveClaims', () => {
  test('les autres fournisseurs ayant des réclamations actives, avec leur nombre, par ordre alphabétique', () => {
    const r = otherSuppliersWithActiveClaims(
      [
        claim({ supplier_name: 'Toko Pharma' }),
        claim({ supplier_name: 'Toko Pharma', statut: 'a_verifier' }),
        claim({ supplier_name: 'Alpha Santé' }),
        claim({ supplier_name: 'Champeaux' }),
      ],
      'Pharmacie du BL inconnue',
    )
    assert.deepEqual(r, [
      { supplier: 'Alpha Santé', count: 1 },
      { supplier: 'Champeaux', count: 1 },
      { supplier: 'Toko Pharma', count: 2 },
    ])
  })

  test('exclut le fournisseur courant, quelle que soit l’écriture de son nom', () => {
    const r = otherSuppliersWithActiveClaims(
      [claim({ supplier_name: 'PHARMACIE DE CHAMPEAUX' }), claim({ supplier_name: 'pharmacie  de champeaux' }), claim({ supplier_name: 'Toko' })],
      'Pharmacie de Champeaux',
    )
    assert.deepEqual(r, [{ supplier: 'Toko', count: 1 }])
  })

  test('ne compte que les réclamations actives', () => {
    const r = otherSuppliersWithActiveClaims(
      [claim({ supplier_name: 'Toko', statut: 'reglee' }), claim({ supplier_name: 'Toko', statut: 'annulee' }), claim({ supplier_name: 'Alpha', statut: 'ouverte' })],
      'Champeaux',
    )
    assert.deepEqual(r, [{ supplier: 'Alpha', count: 1 }])
  })

  test('écritures différentes d’un même autre fournisseur : un seul, nom nettoyé', () => {
    const r = otherSuppliersWithActiveClaims(
      [claim({ supplier_name: ' Toko  Pharma' }), claim({ supplier_name: 'TOKO PHARMA' })],
      'Champeaux',
    )
    assert.deepEqual(r, [{ supplier: 'Toko Pharma', count: 2 }])
  })

  test('aucun autre fournisseur, ou entrées vides : liste vide', () => {
    assert.deepEqual(otherSuppliersWithActiveClaims([claim()], 'Champeaux'), [])
    assert.deepEqual(otherSuppliersWithActiveClaims([], 'Champeaux'), [])
    assert.deepEqual(otherSuppliersWithActiveClaims(null, 'Champeaux'), [])
    assert.deepEqual(otherSuppliersWithActiveClaims([claim({ supplier_name: '  ' })], 'Champeaux'), [])
  })

  test('sans nom de fournisseur courant : tous les fournisseurs ayant des réclamations actives', () => {
    const r = otherSuppliersWithActiveClaims([claim({ supplier_name: 'Toko' }), claim({ supplier_name: 'Champeaux' })], '')
    assert.deepEqual(r.map((x) => x.supplier), ['Champeaux', 'Toko'])
  })
})
