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
  EVENT_TYPES,
  LIMITES,
  STATUT_LABELS,
  TYPE_HINTS,
  TYPE_LABELS,
  activeClaimsForSupplier,
  alertState,
  alertsSummary,
  buildClaimRow,
  buildConfusionRows,
  buildDeduitEvent,
  buildEventRows,
  buildMisEnStockEvent,
  buildRegleEvent,
  buildStockEntryProducts,
  MSG_CONFUSION_IDENTIQUE,
  buildWhatsappMessage,
  bulkConfirmationSentence,
  canonicalSupplierName,
  claimsForRelance,
  claimsToConfirm,
  claimsToDeduct,
  claimsToStock,
  cleanSupplierName,
  daysSince,
  dedupeBlLines,
  dedupeProducts,
  decisionBlockedReason,
  dedupeRecentBls,
  deductionAmount,
  deductionListRows,
  deductionTotals,
  etape3Presente,
  excludeHandledClaims,
  findDuplicateClaims,
  formatDateFr,
  groupBySupplier,
  isActive,
  matchCatalogue,
  montantEur,
  newUuid,
  normalizeClaimInput,
  normalizeLabel,
  otherSuppliersWithActiveClaims,
  parseNombreSaisi,
  preselectSuggestion,
  proposePrices,
  sameProduct,
  stockEntryFileSuffix,
  stockEntryReference,
  stockEntryTotals,
  suggestMatches,
  summarize,
  supplierKey,
  urgency,
  validateClaimInput,
  whatsappUrl,
} from './reclamations.js'
import { generateDeductionXlsxBlob, generateReclamationsXlsxBlob, generateXlsxBlob } from './csvGenerator.js'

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
    assert.deepEqual(STATUT_LABELS, {
      ouverte: 'Ouverte',
      a_verifier: 'À vérifier',
      reglee: 'Réglée',
      annulee: 'Annulée',
      deduite: 'Déduite',
      mise_en_stock: 'Mise en stock',
    })
    assert.equal(DELAI_RELANCE_JOURS, 30)
    assert.equal(DELAI_DECISION_JOURS, 60)
  })

  test('événements acceptés par la base : les 4 de l’étape 1 (même ordre) + deduit et mis_en_stock', () => {
    assert.deepEqual(EVENT_TYPES, ['relance', 'confirme', 'regle', 'annule', 'deduit', 'mis_en_stock'])
  })

  test('bornes : mêmes plafonds que les CHECK SQL (montant en euros, prix en FCFA)', () => {
    assert.equal(LIMITES.montant_eur, 100000000)
    assert.equal(LIMITES.prix_fcfa, 100000000)
    // Les bornes de l'étape 1 n'ont pas bougé.
    assert.equal(LIMITES.quantite, 100000)
    assert.equal(LIMITES.note, 1000)
    assert.equal(LIMITES.bl_reference, 200)
    assert.equal(LIMITES.saisi_par, 100)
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

/* ------------------------------------------------------------------ */
/* Étape 3 : alertes, déduction, mise en stock                         */
/* ------------------------------------------------------------------ */

// Lecture d'un fichier xlsx produit par l'appli : lignes sans les cellules
// vides de fin (sheet_to_json complète chaque ligne à la largeur de la feuille).
async function lireXlsx(blob) {
  const wb = XLSX.read(await blob.arrayBuffer(), { type: 'array' })
  const ws = wb.Sheets[wb.SheetNames[0]]
  const lignes = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }).map((l) => {
    const copie = [...l]
    while (copie.length && copie[copie.length - 1] === '') copie.pop()
    return copie
  })
  return { noms: wb.SheetNames, lignes }
}

describe('étape 3 : les nouveaux statuts ne sont pas actifs', () => {
  const finies = ['deduite', 'mise_en_stock', 'reglee', 'annulee']

  test('isActive : seulement ouverte et a_verifier', () => {
    assert.equal(isActive({ statut: 'deduite' }), false)
    assert.equal(isActive({ statut: 'mise_en_stock' }), false)
    assert.equal(isActive({ statut: 'ouverte' }), true)
    assert.equal(isActive({ statut: 'a_verifier' }), true)
    assert.equal(isActive({ statut: 'DEDUITE' }), false)
    assert.equal(isActive({ statut: 'autre chose' }), false)
  })

  test('urgency, summarize, claimsForRelance, activeClaimsForSupplier, findDuplicateClaims les ignorent', () => {
    const liste = finies.map((statut) => claim({ statut, date_constat: iso(90), prix_eur: 99, quantite: 9 }))
    for (const c of liste) assert.equal(urgency(c, TODAY), null, c.statut)
    const s = summarize(liste, TODAY)
    assert.equal(s.actives, 0)
    assert.equal(s.montantFactureNonLivreEur, 0)
    assert.equal(s.nbSansPrix, 0)
    assert.deepEqual(claimsForRelance(liste, 'Champeaux'), [])
    assert.deepEqual(claimsForRelance(liste, 'Champeaux', { includeAVerifier: true }), [])
    assert.deepEqual(activeClaimsForSupplier(liste, 'Champeaux'), [])
    assert.deepEqual(otherSuppliersWithActiveClaims(liste, 'Autre'), [])
    const base = { supplier_name: 'Champeaux', bl_reference: 'F1', type: 'facture_non_livre', designation: 'X' }
    assert.deepEqual(findDuplicateClaims(liste, base), [])
  })

  test('une réclamation déduite ou mise en stock ne part jamais dans la relance ni dans le fichier fournisseur', async () => {
    const liste = [
      claim({ designation: 'RESTE OUVERT', statut: 'ouverte' }),
      claim({ designation: 'DEJA DEDUIT', statut: 'deduite' }),
      claim({ designation: 'DEJA EN STOCK', statut: 'mise_en_stock', type: 'livre_non_facture' }),
    ]
    const aRelancer = claimsForRelance(liste, 'Champeaux')
    assert.deepEqual(aRelancer.map((c) => c.designation), ['RESTE OUVERT'])
    const message = buildWhatsappMessage(aRelancer, { today: TODAY })
    assert.ok(!/DEJA/.test(message))
    const { lignes } = await lireXlsx(generateReclamationsXlsxBlob(aRelancer, { supplierName: 'Champeaux', today: TODAY }))
    assert.ok(!/DEJA/.test(JSON.stringify(lignes)))
    assert.deepEqual(lignes[2], ['Nombre de lignes', '1'])
  })
})

describe('alertState', () => {
  const etat = (jours, over = {}) => alertState(claim({ date_constat: iso(jours), ...over }), TODAY)

  test('inactive → null (réglée, annulée, déduite, mise en stock, entrée absurde)', () => {
    for (const statut of ['reglee', 'annulee', 'deduite', 'mise_en_stock']) assert.equal(etat(90, { statut }), null, statut)
    assert.equal(alertState(null, TODAY), null)
    assert.equal(alertState(undefined, TODAY), null)
    assert.equal(alertState({}, TODAY), null)
    assert.equal(alertState('texte', TODAY), null)
  })

  test('« à vérifier » reste « à vérifier » quel que soit l’âge', () => {
    for (const jours of [0, 10, 29, 30, 59, 60, 400]) assert.equal(etat(jours, { statut: 'a_verifier', origine: 'reprise' }), 'a_verifier', `${jours} j`)
    // Même relancée : il faut d'abord confirmer.
    assert.equal(etat(45, { statut: 'a_verifier', derniere_relance: iso(1) }), 'a_verifier')
  })

  test('frontières : 0, 29 → récente ; 30, 59 → à relancer ; 60 et plus → à trancher', () => {
    assert.equal(etat(0), 'recente')
    assert.equal(etat(1), 'recente')
    assert.equal(etat(29), 'recente')
    assert.equal(etat(30), 'a_relancer')
    assert.equal(etat(31), 'a_relancer')
    assert.equal(etat(59), 'a_relancer')
    assert.equal(etat(60), 'a_trancher')
    assert.equal(etat(61), 'a_trancher')
    assert.equal(etat(400), 'a_trancher')
  })

  test('même résultat pour les deux types de réclamation', () => {
    assert.equal(etat(30, { type: 'livre_non_facture' }), 'a_relancer')
    assert.equal(etat(60, { type: 'livre_non_facture' }), 'a_trancher')
  })

  test('relance : seule une relance faite à partir du 30e jour compte', () => {
    // Constat il y a 45 jours = 31/10/2026 ; le 30e jour est le 30/11/2026.
    assert.equal(iso(45), '2026-10-31')
    const avec = (derniere_relance) => etat(45, { derniere_relance, nb_relances: 1 })
    assert.equal(avec(null), 'a_relancer')
    assert.equal(avec('2026-11-10T12:00:00+00:00'), 'a_relancer') // relance au 10e jour : trop tôt
    assert.equal(avec('2026-11-29T12:00:00+00:00'), 'a_relancer') // la veille du 30e jour
    assert.equal(avec('2026-11-30T12:00:00+00:00'), 'relancee') // exactement le 30e jour
    assert.equal(avec('2026-12-01T12:00:00+00:00'), 'relancee')
    assert.equal(avec('2026-12-15T09:00:00+00:00'), 'relancee')
    // Date seule, objet Date, format Postgres avec fuseau « +00 ».
    assert.equal(avec('2026-11-30'), 'relancee')
    assert.equal(avec('2026-11-29'), 'a_relancer')
    assert.equal(avec(new Date(2026, 10, 30, 12)), 'relancee')
    assert.equal(avec(new Date(2026, 10, 29, 12)), 'a_relancer')
    assert.equal(avec('2026-12-01 12:00:00+00'), 'relancee')
  })

  test('relance faite le jour même où la réclamation atteint 30 jours', () => {
    const c = claim({ date_constat: iso(30), derniere_relance: '2026-12-15T09:00:00' })
    assert.equal(alertState(c, TODAY), 'relancee')
    assert.equal(alertState({ ...c, derniere_relance: '2026-12-14T09:00:00' }, TODAY), 'a_relancer')
  })

  test('une relance ne change rien passé 60 jours (à trancher) ni avant 30 jours (récente)', () => {
    assert.equal(etat(70, { derniere_relance: iso(1), nb_relances: 4 }), 'a_trancher')
    assert.equal(etat(60, { derniere_relance: iso(0) }), 'a_trancher')
    assert.equal(etat(20, { derniere_relance: iso(1), nb_relances: 1 }), 'recente')
    assert.equal(etat(29, { derniere_relance: iso(0), nb_relances: 1 }), 'recente')
  })

  test('relance illisible ou absente → comme pas de relance', () => {
    for (const v of [undefined, null, '', 'abc', '2026-13-45', 12, {}, NaN, new Date('x')]) {
      assert.equal(etat(45, { derniere_relance: v }), 'a_relancer', String(v))
    }
  })

  test('dates de constat invalides : pas d’exception, réclamation récente', () => {
    for (const v of [undefined, null, '', '   ', 'abc', '2026-13-45', '2026-02-30', '15/12/2026', 42, {}, new Date('x')]) {
      assert.equal(alertState(claim({ date_constat: v }), TODAY), 'recente', String(v))
    }
    // Date de constat dans le futur : 0 jour.
    assert.equal(alertState(claim({ date_constat: '2099-01-01' }), TODAY), 'recente')
  })

  test('« aujourd’hui » absent, nul, illisible ou en texte : pas d’exception', () => {
    const vieille = claim({ date_constat: '2000-01-01' })
    assert.equal(alertState(vieille), 'a_trancher')
    assert.equal(alertState(vieille, null), 'a_trancher')
    assert.equal(alertState(vieille, 'abc'), 'a_trancher')
    assert.equal(alertState(vieille, new Date('x')), 'a_trancher')
    assert.equal(alertState(claim({ date_constat: iso(60) }), '2026-12-15'), 'a_trancher')
    assert.equal(alertState(claim({ date_constat: iso(29) }), '2026-12-15'), 'recente')
  })

  test('l’heure de la journée ne change rien', () => {
    const c = claim({ date_constat: iso(30) })
    assert.equal(alertState(c, new Date(2026, 11, 15, 0, 0, 1)), 'a_relancer')
    assert.equal(alertState(c, new Date(2026, 11, 15, 23, 59, 59)), 'a_relancer')
    assert.equal(alertState(c, new Date(2026, 11, 14, 23, 59, 59)), 'recente')
  })

  test('passage à l’heure d’été et d’hiver : les jours se comptent en jours calendaires', () => {
    // Printemps : 29/03/2026 ne dure que 23 h. 01/03 + 30 jours = 31/03.
    const mars = claim({ date_constat: '2026-03-01' })
    assert.equal(alertState(mars, new Date(2026, 2, 31, 0, 30)), 'a_relancer')
    assert.equal(alertState(mars, new Date(2026, 2, 30, 23, 59)), 'recente')
    assert.equal(alertState({ ...mars, derniere_relance: '2026-03-31T00:10:00' }, new Date(2026, 2, 31, 0, 30)), 'relancee')
    assert.equal(alertState({ ...mars, derniere_relance: '2026-03-30T23:50:00' }, new Date(2026, 2, 31, 0, 30)), 'a_relancer')
    // Automne : 25/10/2026 dure 25 h. 01/10 + 30 jours = 31/10 ; + 60 = 30/11.
    const octobre = claim({ date_constat: '2026-10-01' })
    assert.equal(alertState(octobre, new Date(2026, 9, 31, 0, 10)), 'a_relancer')
    assert.equal(alertState(octobre, new Date(2026, 9, 30, 23, 59)), 'recente')
    assert.equal(alertState(octobre, new Date(2026, 10, 30, 0, 10)), 'a_trancher')
    assert.equal(alertState(octobre, new Date(2026, 10, 29, 23, 59)), 'a_relancer')
  })

  test('même résultat dans plusieurs fuseaux horaires (sous-processus avec TZ)', () => {
    const script = `
      import { alertState } from ${JSON.stringify(new URL('./reclamations.js', import.meta.url).href)}
      const c = (date_constat, derniere_relance = null) => ({ statut: 'ouverte', date_constat, derniere_relance })
      const r = [
        alertState(c('2026-03-01', '2026-03-31T00:10:00'), new Date(2026, 2, 31, 0, 30)),
        alertState(c('2026-03-01', '2026-03-30T23:50:00'), new Date(2026, 2, 31, 0, 30)),
        alertState(c('2026-10-01'), new Date(2026, 9, 31, 0, 10)),
        alertState(c('2026-10-01'), new Date(2026, 9, 30, 23, 59)),
        alertState(c('2026-10-01'), new Date(2026, 10, 30, 0, 10)),
        alertState(c('2026-12-01'), new Date(2026, 11, 15, 12)),
      ]
      console.log(JSON.stringify(r))
    `
    for (const tz of ['Europe/Paris', 'Africa/Abidjan', 'America/Los_Angeles', 'Pacific/Auckland', 'America/Sao_Paulo']) {
      const sortie = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      })
      assert.deepEqual(JSON.parse(sortie), ['relancee', 'a_relancer', 'a_relancer', 'recente', 'a_trancher', 'recente'], `fuseau ${tz}`)
    }
  })

  test('ne modifie pas la réclamation reçue', () => {
    const c = claim({ date_constat: iso(45), derniere_relance: iso(3) })
    const avant = JSON.stringify(c)
    alertState(c, TODAY)
    assert.equal(JSON.stringify(c), avant)
  })
})

describe('alertsSummary', () => {
  const jeu = () => [
    claim({ designation: 'récente', type: 'facture_non_livre', date_constat: iso(5) }),
    claim({ designation: 'à relancer FNL', type: 'facture_non_livre', date_constat: iso(30) }),
    claim({ designation: 'déjà relancée', type: 'facture_non_livre', date_constat: iso(45), derniere_relance: iso(10), nb_relances: 1 }),
    claim({ designation: 'à relancer LNF', type: 'livre_non_facture', date_constat: iso(30) }),
    claim({ designation: 'déduire 1', type: 'facture_non_livre', date_constat: iso(60), quantite: 2, prix_eur: 10 }),
    claim({ designation: 'déduire sans prix', type: 'facture_non_livre', date_constat: iso(100), quantite: 3, prix_eur: null }),
    claim({ designation: 'déduire 0,1', type: 'facture_non_livre', date_constat: iso(80), quantite: 1, prix_eur: 0.1 }),
    claim({ designation: 'déduire 0,2', type: 'facture_non_livre', date_constat: iso(80), quantite: 1, prix_eur: 0.2 }),
    claim({ designation: 'stock 1', type: 'livre_non_facture', date_constat: iso(61), quantite: 4, prix_eur: null }),
    claim({ designation: 'stock 2', type: 'livre_non_facture', date_constat: iso(200), quantite: 6, prix_eur: 5 }),
    claim({ designation: 'ancienne à confirmer', type: 'facture_non_livre', date_constat: iso(300), statut: 'a_verifier', origine: 'reprise' }),
    claim({ designation: 'récente à confirmer', type: 'livre_non_facture', date_constat: iso(5), statut: 'a_verifier', origine: 'reprise' }),
    claim({ designation: 'réglée', date_constat: iso(90), statut: 'reglee' }),
    claim({ designation: 'annulée', date_constat: iso(90), statut: 'annulee' }),
    claim({ designation: 'déduite', date_constat: iso(90), statut: 'deduite', prix_eur: 50 }),
    claim({ designation: 'mise en stock', type: 'livre_non_facture', date_constat: iso(90), statut: 'mise_en_stock' }),
  ]

  test('jeu mixte : relancer, trancher, vérifier, à déduire, à mettre en stock', () => {
    const s = alertsSummary(jeu(), TODAY)
    assert.deepEqual(s, {
      aRelancer: 2, // 30 j FNL + 30 j LNF (la relancée ne compte pas)
      aTrancher: 6, // 60, 100, 80, 80 (facturés) + 61, 200 (livrés)
      aVerifier: 2,
      aDeduire: { count: 4, unites: 7, montantEur: 20.3, nbSansPrix: 1 },
      aMettreEnStock: { count: 2, unites: 10 },
      total: 10,
    })
  })

  test('total = à relancer + à trancher + à vérifier', () => {
    const s = alertsSummary(jeu(), TODAY)
    assert.equal(s.total, s.aRelancer + s.aTrancher + s.aVerifier)
  })

  test('les « à vérifier » vieux ne sont ni à déduire ni à mettre en stock', () => {
    const s = alertsSummary(
      [
        claim({ type: 'facture_non_livre', statut: 'a_verifier', date_constat: iso(300), prix_eur: 10 }),
        claim({ type: 'livre_non_facture', statut: 'a_verifier', date_constat: iso(300) }),
      ],
      TODAY,
    )
    assert.equal(s.aVerifier, 2)
    assert.equal(s.aTrancher, 0)
    assert.deepEqual(s.aDeduire, { count: 0, unites: 0, montantEur: 0, nbSansPrix: 0 })
    assert.deepEqual(s.aMettreEnStock, { count: 0, unites: 0 })
  })

  test('liste vide, absente ou avec des éléments vides : tout à zéro, pas d’exception', () => {
    const zero = {
      aRelancer: 0,
      aTrancher: 0,
      aVerifier: 0,
      aDeduire: { count: 0, unites: 0, montantEur: 0, nbSansPrix: 0 },
      aMettreEnStock: { count: 0, unites: 0 },
      total: 0,
    }
    assert.deepEqual(alertsSummary([], TODAY), zero)
    assert.deepEqual(alertsSummary(undefined, TODAY), zero)
    assert.deepEqual(alertsSummary(null, TODAY), zero)
    assert.deepEqual(alertsSummary([null, undefined, {}, 'x'], TODAY), zero)
  })

  test('pas de bruit de virgule flottante, quantités décimales arrondies', () => {
    const s = alertsSummary(
      [
        claim({ type: 'facture_non_livre', date_constat: iso(70), quantite: 1, prix_eur: 0.1 }),
        claim({ type: 'facture_non_livre', date_constat: iso(70), quantite: 1, prix_eur: 0.2 }),
        claim({ type: 'facture_non_livre', date_constat: iso(70), quantite: 0.1, prix_eur: 1 }),
        claim({ type: 'facture_non_livre', date_constat: iso(70), quantite: 0.2, prix_eur: 1 }),
      ],
      TODAY,
    )
    assert.equal(s.aDeduire.montantEur, 0.6)
    assert.equal(s.aDeduire.unites, 2.3)
  })

  test('une quantité illisible ne fait pas planter la synthèse', () => {
    const s = alertsSummary([claim({ type: 'livre_non_facture', date_constat: iso(70), quantite: 'x' })], TODAY)
    assert.deepEqual(s.aMettreEnStock, { count: 1, unites: 0 })
  })

  test('« aujourd’hui » par défaut ne plante pas', () => {
    assert.equal(alertsSummary([claim({ date_constat: '2000-01-01' })]).aTrancher, 1)
  })
})

describe('claimsToDeduct / claimsToStock / claimsToConfirm', () => {
  const liste = () => [
    claim({ id: 10, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'facture_non_livre', date_constat: iso(60), designation: 'A 60 j' }),
    claim({ id: 11, supplier_name: 'Pharmacie de  Champéaux', type: 'facture_non_livre', date_constat: iso(120), designation: 'B 120 j' }),
    claim({ id: 12, supplier_name: 'pharmacie de champeaux', type: 'facture_non_livre', date_constat: iso(59), designation: 'C 59 j' }),
    claim({ id: 13, supplier_name: 'Champeaux', type: 'facture_non_livre', date_constat: iso(90), designation: 'D autre nom' }),
    claim({ id: 14, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'livre_non_facture', date_constat: iso(70), designation: 'E livré' }),
    claim({ id: 15, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'facture_non_livre', date_constat: iso(90), statut: 'a_verifier', origine: 'reprise', designation: 'F à vérifier' }),
    claim({ id: 16, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'facture_non_livre', date_constat: iso(90), statut: 'reglee', designation: 'G réglée' }),
    claim({ id: 17, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'facture_non_livre', date_constat: iso(90), statut: 'deduite', designation: 'H déduite' }),
    claim({ id: 18, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'livre_non_facture', date_constat: iso(90), statut: 'mise_en_stock', designation: 'I en stock' }),
    claim({ id: 19, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'facture_non_livre', date_constat: iso(90), statut: 'annulee', designation: 'J annulée' }),
    claim({ id: 20, supplier_name: 'Toko', type: 'facture_non_livre', date_constat: iso(100), designation: 'K Toko' }),
    claim({ id: 21, supplier_name: 'Toko', type: 'livre_non_facture', date_constat: iso(100), designation: 'L Toko livré' }),
    claim({ id: 22, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'facture_non_livre', date_constat: null, designation: 'M sans date' }),
  ]
  const noms = (l) => l.map((c) => c.designation[0])

  test('claimsToDeduct : facturés non livrés confirmés de 60 jours ou plus, du fournisseur (casse, accents, espaces)', () => {
    assert.deepEqual(noms(claimsToDeduct(liste(), 'PHARMACIE DE CHAMPEAUX', TODAY)), ['B', 'A'])
    assert.deepEqual(noms(claimsToDeduct(liste(), 'pharmacie de champeaux', TODAY)), ['B', 'A'])
    assert.deepEqual(noms(claimsToDeduct(liste(), '  Pharmacie  de  Champéaux ', TODAY)), ['B', 'A'])
    assert.deepEqual(noms(claimsToDeduct(liste(), 'Toko', TODAY)), ['K'])
    assert.deepEqual(noms(claimsToDeduct(liste(), 'Champeaux', TODAY)), ['D'])
  })

  test('claimsToDeduct : frontière à 60 jours (59 non, 60 oui)', () => {
    const l = liste()
    assert.ok(!claimsToDeduct(l, 'PHARMACIE DE CHAMPEAUX', TODAY).some((c) => c.id === 12))
    assert.ok(claimsToDeduct(l, 'PHARMACIE DE CHAMPEAUX', TODAY).some((c) => c.id === 10))
  })

  test('claimsToStock : livrés non facturés confirmés de 60 jours ou plus', () => {
    assert.deepEqual(noms(claimsToStock(liste(), 'PHARMACIE DE CHAMPEAUX', TODAY)), ['E'])
    assert.deepEqual(noms(claimsToStock(liste(), 'toko', TODAY)), ['L'])
    assert.deepEqual(claimsToStock(liste(), 'Champeaux', TODAY), [])
  })

  test('statuts exclus : à vérifier, réglée, annulée, déduite, mise en stock ; date illisible exclue', () => {
    const tous = [...claimsToDeduct(liste(), null, TODAY), ...claimsToStock(liste(), null, TODAY)]
    for (const lettre of ['F', 'G', 'H', 'I', 'J', 'M']) assert.ok(!tous.some((c) => c.designation[0] === lettre), lettre)
    assert.ok(tous.every((c) => c.statut === 'ouverte'))
  })

  test('sans nom de fournisseur (null / undefined) : tous les fournisseurs, plus anciennes d’abord', () => {
    assert.deepEqual(noms(claimsToDeduct(liste(), null, TODAY)), ['B', 'K', 'D', 'A'])
    assert.deepEqual(noms(claimsToDeduct(liste(), undefined, TODAY)), ['B', 'K', 'D', 'A'])
    assert.deepEqual(noms(claimsToStock(liste(), null, TODAY)), ['L', 'E'])
  })

  test('nom vide ou blanc, ou fournisseur inconnu : liste vide (jamais « tous »)', () => {
    for (const v of ['', '   ', '\t']) {
      assert.deepEqual(claimsToDeduct(liste(), v, TODAY), [], JSON.stringify(v))
      assert.deepEqual(claimsToStock(liste(), v, TODAY), [], JSON.stringify(v))
      assert.deepEqual(claimsToConfirm(liste(), v), [], JSON.stringify(v))
    }
    assert.deepEqual(claimsToDeduct(liste(), 'Inconnu', TODAY), [])
    assert.deepEqual(claimsToStock(liste(), 'Inconnu', TODAY), [])
    assert.deepEqual(claimsToConfirm(liste(), 'Inconnu'), [])
  })

  test('tri : plus anciennes d’abord, puis ordre de saisie (id)', () => {
    const l = [
      claim({ id: 5, type: 'facture_non_livre', date_constat: iso(70), designation: 'e' }),
      claim({ id: 3, type: 'facture_non_livre', date_constat: iso(70), designation: 'c' }),
      claim({ id: 9, type: 'facture_non_livre', date_constat: iso(200), designation: 'a' }),
      claim({ id: 4, type: 'facture_non_livre', date_constat: iso(90), designation: 'b' }),
    ]
    assert.deepEqual(claimsToDeduct(l, null, TODAY).map((c) => c.designation), ['a', 'b', 'c', 'e'])
  })

  test('ne modifie pas la liste reçue et accepte une liste absente', () => {
    const l = liste()
    const ordre = l.map((c) => c.id)
    claimsToDeduct(l, null, TODAY)
    claimsToStock(l, null, TODAY)
    claimsToConfirm(l, null)
    assert.deepEqual(l.map((c) => c.id), ordre)
    assert.deepEqual(claimsToDeduct(undefined, 'X', TODAY), [])
    assert.deepEqual(claimsToStock(null, null, TODAY), [])
    assert.deepEqual(claimsToConfirm(undefined, null), [])
    assert.deepEqual(claimsToDeduct([null, undefined, 'x', {}], null, TODAY), [])
  })

  test('« aujourd’hui » par défaut', () => {
    assert.equal(claimsToDeduct([claim({ date_constat: '2000-01-01' })], null).length, 1)
  })

  test('claimsToConfirm : les « à vérifier », tous types, du fournisseur ou de tous, plus anciennes d’abord', () => {
    const l = [
      claim({ id: 1, supplier_name: 'La Poste', statut: 'a_verifier', date_constat: '2025-10-21', designation: 'p1' }),
      claim({ id: 2, supplier_name: 'La Poste', statut: 'a_verifier', date_constat: '2025-10-21', designation: 'p2' }),
      claim({ id: 3, supplier_name: 'Toko', type: 'livre_non_facture', statut: 'a_verifier', date_constat: '2025-10-21', designation: 't1' }),
      claim({ id: 4, supplier_name: 'Champeaux', statut: 'a_verifier', date_constat: '2026-11-18', designation: 'c1' }),
      claim({ id: 5, supplier_name: 'Champeaux', statut: 'ouverte', date_constat: '2025-01-01', designation: 'ouverte' }),
      claim({ id: 6, supplier_name: 'Champeaux', statut: 'reglee', date_constat: '2025-01-01', designation: 'reglee' }),
      claim({ id: 7, supplier_name: 'Champeaux', statut: 'deduite', date_constat: '2025-01-01', designation: 'deduite' }),
    ]
    assert.deepEqual(claimsToConfirm(l, null).map((c) => c.designation), ['p1', 'p2', 't1', 'c1'])
    assert.deepEqual(claimsToConfirm(l, 'LA POSTE').map((c) => c.designation), ['p1', 'p2'])
    assert.deepEqual(claimsToConfirm(l, 'toko').map((c) => c.designation), ['t1'])
    assert.deepEqual(claimsToConfirm(l, 'champeaux').map((c) => c.designation), ['c1'])
  })
})

describe('parseNombreSaisi', () => {
  test('nombres, textes à la française, espaces', () => {
    assert.equal(parseNombreSaisi(2.145), 2.145)
    assert.equal(parseNombreSaisi('2,145'), 2.145)
    assert.equal(parseNombreSaisi('2.145'), 2.145)
    assert.equal(parseNombreSaisi(' 1 200,5 '), 1200.5)
    assert.equal(parseNombreSaisi('1 200'), 1200)
    assert.equal(parseNombreSaisi(0), 0)
    assert.equal(parseNombreSaisi('0'), 0)
    assert.equal(parseNombreSaisi('-3'), -3)
  })
  test('vide, illisible, pas un nombre → null', () => {
    for (const v of ['', '  ', 'abc', '1.234,5', '12 €', '1e3', NaN, Infinity, -Infinity, null, undefined, true, {}, [], [5], '0x10']) {
      assert.equal(parseNombreSaisi(v), null, String(v))
    }
  })
})

describe('deductionAmount', () => {
  const alepsal = (over = {}) => claim({ type: 'facture_non_livre', designation: 'ALEPSAL 50 MG', quantite: 2, prix_eur: 2.145, ...over })

  test('sans prix saisi : prix de la facture, source « facture »', () => {
    const attendu = { unitPriceEur: 2.145, montantEur: 4.29, source: 'facture' }
    assert.deepEqual(deductionAmount(alepsal()), attendu)
    assert.deepEqual(deductionAmount(alepsal(), undefined), attendu)
    assert.deepEqual(deductionAmount(alepsal(), null), attendu)
    assert.deepEqual(deductionAmount(alepsal(), ''), attendu)
    assert.deepEqual(deductionAmount(alepsal(), '   '), attendu)
  })

  test('prix saisi : il PRIME sur celui de la facture (nombre ou texte à la française)', () => {
    assert.deepEqual(deductionAmount(alepsal(), 3), { unitPriceEur: 3, montantEur: 6, source: 'saisi' })
    assert.deepEqual(deductionAmount(alepsal(), '2,5'), { unitPriceEur: 2.5, montantEur: 5, source: 'saisi' })
    assert.deepEqual(deductionAmount(alepsal(), '2.5'), { unitPriceEur: 2.5, montantEur: 5, source: 'saisi' })
    assert.deepEqual(deductionAmount(alepsal(), ' 1 200,5 '), { unitPriceEur: 1200.5, montantEur: 2401, source: 'saisi' })
  })

  test('prix saisi quand la réclamation n’a pas de prix (La Poste, Toko…)', () => {
    const sansPrix = alepsal({ prix_eur: null, quantite: 14 })
    assert.deepEqual(deductionAmount(sansPrix, '1,5'), { unitPriceEur: 1.5, montantEur: 21, source: 'saisi' })
  })

  test('un prix à zéro est un vrai prix (gratuit), pas « inconnu »', () => {
    assert.deepEqual(deductionAmount(alepsal(), 0), { unitPriceEur: 0, montantEur: 0, source: 'saisi' })
    assert.deepEqual(deductionAmount(alepsal(), '0'), { unitPriceEur: 0, montantEur: 0, source: 'saisi' })
    assert.deepEqual(deductionAmount(alepsal({ prix_eur: 0 })), { unitPriceEur: 0, montantEur: 0, source: 'facture' })
  })

  test('prix saisi illisible ou négatif : ignoré, on retombe sur le prix connu', () => {
    for (const v of ['abc', '-3', -1, NaN, Infinity, '12 €', {}, true]) {
      assert.deepEqual(deductionAmount(alepsal(), v), { unitPriceEur: 2.145, montantEur: 4.29, source: 'facture' }, String(v))
    }
  })

  test('aucun prix nulle part → tout est null', () => {
    const nul = { unitPriceEur: null, montantEur: null, source: null }
    assert.deepEqual(deductionAmount(alepsal({ prix_eur: null })), nul)
    assert.deepEqual(deductionAmount(alepsal({ prix_eur: undefined })), nul)
    assert.deepEqual(deductionAmount(alepsal({ prix_eur: '' })), nul)
    assert.deepEqual(deductionAmount(alepsal({ prix_eur: null }), 'abc'), nul)
    assert.deepEqual(deductionAmount(alepsal({ prix_eur: null }), '-1'), nul)
    assert.deepEqual(deductionAmount(null), nul)
    assert.deepEqual(deductionAmount(undefined, undefined), nul)
    assert.deepEqual(deductionAmount({}), nul)
  })

  test('arrondi à 6 décimales : 3 × 0,1 = 0,3 (pas 0,30000000000000004)', () => {
    assert.equal(deductionAmount(alepsal({ quantite: 3, prix_eur: 0.1 })).montantEur, 0.3)
    assert.equal(deductionAmount(alepsal({ quantite: 3 }), '0,1').montantEur, 0.3)
    assert.equal(deductionAmount(alepsal({ quantite: 1.1, prix_eur: 0.1 })).montantEur, 0.11)
    assert.equal(deductionAmount(alepsal({ quantite: 3, prix_eur: 1.2345 })).montantEur, 3.7035)
  })

  test('quantité illisible : le prix est connu, le montant ne l’est pas', () => {
    assert.deepEqual(deductionAmount(alepsal({ quantite: null })), { unitPriceEur: 2.145, montantEur: null, source: 'facture' })
    assert.deepEqual(deductionAmount(alepsal({ quantite: 'x' }), 2), { unitPriceEur: 2, montantEur: null, source: 'saisi' })
  })

  test('même résultat que montantEur quand le prix vient de la facture', () => {
    const c = alepsal({ quantite: 7, prix_eur: 1.2345 })
    assert.equal(deductionAmount(c).montantEur, montantEur(c))
  })
})

describe('deductionTotals', () => {
  const ligneD = (over, unitPriceEur) => ({ claim: claim({ type: 'facture_non_livre', ...over }), ...(unitPriceEur === undefined ? {} : { unitPriceEur }) })
  const items = () => [
    ligneD({ quantite: 2, prix_eur: 2.145 }), // 4,29
    ligneD({ quantite: 3, prix_eur: 0.1 }), // 0,3
    ligneD({ quantite: 1, prix_eur: null }, '3'), // 3 (prix saisi)
    ligneD({ quantite: 5, prix_eur: null }), // sans prix
  ]

  test('somme en euros, prix saisis pris en compte, lignes sans prix comptées à part', () => {
    assert.deepEqual(deductionTotals(items(), 655.957), { montantEur: 7.59, montantFcfa: Math.round(7.59 * 655.957), nbSansPrix: 1 })
    assert.equal(Math.round(7.59 * 655.957), 4979)
  })

  test('le prix saisi prime sur le prix de la facture dans le total', () => {
    const t = deductionTotals([ligneD({ quantite: 2, prix_eur: 2.145 }, '10')], 650)
    assert.deepEqual(t, { montantEur: 20, montantFcfa: 13000, nbSansPrix: 0 })
  })

  test('3 × 0,1 : pas de bruit de virgule flottante', () => {
    assert.equal(deductionTotals([ligneD({ quantite: 3, prix_eur: 0.1 })], 1).montantEur, 0.3)
    assert.equal(deductionTotals([ligneD({ quantite: 1, prix_eur: 0.1 }), ligneD({ quantite: 1, prix_eur: 0.2 })]).montantEur, 0.3)
  })

  test('taux absent ou invalide → pas de total en FCFA (jamais NaN)', () => {
    for (const taux of [undefined, null, '', 0, -5, '-5', NaN, Infinity, 'abc', {}]) {
      const t = deductionTotals(items(), taux)
      assert.equal(t.montantFcfa, null, String(taux))
      assert.equal(t.montantEur, 7.59)
    }
    assert.equal(deductionTotals(items()).montantFcfa, null)
  })

  test('taux en texte à la française', () => {
    assert.equal(deductionTotals(items(), '655,957').montantFcfa, 4979)
  })

  test('FCFA : entier arrondi', () => {
    const t = deductionTotals([ligneD({ quantite: 1, prix_eur: 1 })], 655.957)
    assert.equal(t.montantFcfa, 656)
    assert.ok(Number.isInteger(t.montantFcfa))
  })

  test('liste vide, absente ou avec des éléments vides', () => {
    assert.deepEqual(deductionTotals([], 655.957), { montantEur: 0, montantFcfa: 0, nbSansPrix: 0 })
    assert.deepEqual(deductionTotals(undefined), { montantEur: 0, montantFcfa: null, nbSansPrix: 0 })
    assert.deepEqual(deductionTotals([null, {}, { claim: null }], 650), { montantEur: 0, montantFcfa: 0, nbSansPrix: 3 })
  })

  test('tout est sans prix', () => {
    assert.deepEqual(deductionTotals([ligneD({ prix_eur: null }), ligneD({ prix_eur: null })], 650), { montantEur: 0, montantFcfa: 0, nbSansPrix: 2 })
  })
})

describe('buildDeduitEvent', () => {
  const alepsal = (over = {}) =>
    claim({ id: 7, type: 'facture_non_livre', designation: 'ALEPSAL 50 MG', quantite: 2, prix_eur: 2.145, bl_reference: '260016393', ...over })

  test('prix de la facture : payload complet et note en français', () => {
    const { reclamationId, payload } = buildDeduitEvent({ claim: alepsal() }, { blReference: ' 260018000 ', saisiPar: ' Awa ' })
    assert.equal(reclamationId, 7)
    assert.deepEqual(payload, {
      event: 'deduit',
      bl_reference: '260018000',
      quantite: 2,
      montant_eur: 4.29,
      note: 'Déduit au règlement de la facture N° 260018000 : 2 × ALEPSAL 50 MG à 2,145 € = 4,29 € HT (prix de la facture)',
      saisi_par: 'Awa',
    })
  })

  test('prix saisi : il prime, et la note le dit', () => {
    const { payload } = buildDeduitEvent({ claim: alepsal(), unitPriceEur: '3' }, { blReference: 'F-9' })
    assert.equal(payload.montant_eur, 6)
    assert.equal(payload.note, 'Déduit au règlement de la facture N° F-9 : 2 × ALEPSAL 50 MG à 3,00 € = 6,00 € HT (prix saisi)')
    assert.equal(payload.saisi_par, null)
  })

  test('prix saisi pour une réclamation sans prix (La Poste : 14 unités)', () => {
    const { payload } = buildDeduitEvent({ claim: alepsal({ prix_eur: null, quantite: 14 }), unitPriceEur: '1,25' }, { blReference: 'F-9' })
    assert.equal(payload.quantite, 14)
    assert.equal(payload.montant_eur, 17.5)
    assert.match(payload.note, /14 × ALEPSAL 50 MG à 1,25 € = 17,50 € HT \(prix saisi\)/)
  })

  test('quantité décimale écrite à la française', () => {
    const { payload } = buildDeduitEvent({ claim: alepsal({ quantite: 1.5, prix_eur: 2 }) }, { blReference: 'F-9' })
    assert.equal(payload.quantite, 1.5)
    assert.match(payload.note, /1,5 × ALEPSAL/)
  })

  test('le payload passe tel quel dans buildEventRows / addEvent', () => {
    const { reclamationId, payload } = buildDeduitEvent({ claim: alepsal() }, { blReference: 'F-9', saisiPar: 'Awa' })
    const { rows, errors } = buildEventRows([reclamationId], payload)
    assert.deepEqual(errors, [])
    assert.deepEqual(rows, [{ reclamation_id: 7, ...payload }])
  })

  test('erreurs claires : autre type, montant inconnu, facture vide, réclamation absente', () => {
    assert.throws(() => buildDeduitEvent({ claim: alepsal({ type: 'livre_non_facture' }) }, { blReference: 'F-9' }), /facturés non livrés/)
    assert.throws(() => buildDeduitEvent({ claim: alepsal({ type: null }) }, { blReference: 'F-9' }), /facturés non livrés/)
    assert.throws(() => buildDeduitEvent({ claim: alepsal({ prix_eur: null }) }, { blReference: 'F-9' }), /prix .* inconnu/)
    assert.throws(() => buildDeduitEvent({ claim: alepsal({ prix_eur: null }), unitPriceEur: 'abc' }, { blReference: 'F-9' }), /prix .* inconnu/)
    assert.throws(() => buildDeduitEvent({ claim: alepsal() }, { blReference: '' }), /numéro de la facture/)
    assert.throws(() => buildDeduitEvent({ claim: alepsal() }, { blReference: '   ' }), /numéro de la facture/)
    assert.throws(() => buildDeduitEvent({ claim: alepsal() }, {}), /numéro de la facture/)
    assert.throws(() => buildDeduitEvent({ claim: alepsal() }), /numéro de la facture/)
    assert.throws(() => buildDeduitEvent({}, { blReference: 'F-9' }), /Aucune réclamation/)
    assert.throws(() => buildDeduitEvent(null, { blReference: 'F-9' }), /Aucune réclamation/)
    assert.throws(() => buildDeduitEvent(undefined), /Aucune réclamation/)
  })

  test('numéro de facture trop long ou montant au-delà de la borne : refusé avec un message clair', () => {
    assert.throws(() => buildDeduitEvent({ claim: alepsal() }, { blReference: 'F'.repeat(201) }), /trop long/)
    assert.doesNotThrow(() => buildDeduitEvent({ claim: alepsal() }, { blReference: 'F'.repeat(200) }))
    assert.throws(() => buildDeduitEvent({ claim: alepsal({ quantite: 100000, prix_eur: 5000 }) }, { blReference: 'F-9' }), /trop grand/)
  })

  test('note : jamais plus de 1 000 caractères, nom de la personne tronqué à 100', () => {
    const { payload } = buildDeduitEvent({ claim: alepsal({ designation: 'Z'.repeat(2000) }) }, { blReference: 'F-9', saisiPar: 'N'.repeat(300) })
    assert.equal(payload.note.length, 1000)
    assert.equal(payload.saisi_par.length, 100)
    assert.deepEqual(buildEventRows([1], payload).errors, [])
  })

  test('sans id de réclamation : reclamationId null (c’est addEvent qui refusera)', () => {
    const c = alepsal()
    delete c.id
    assert.equal(buildDeduitEvent({ claim: c }, { blReference: 'F-9' }).reclamationId, null)
  })

  test('ne modifie pas la réclamation reçue', () => {
    const c = alepsal()
    const avant = JSON.stringify(c)
    buildDeduitEvent({ claim: c, unitPriceEur: '5' }, { blReference: 'F-9' })
    assert.equal(JSON.stringify(c), avant)
  })
})

/* ------------------------------------------------------------------ */
/* Mise en stock                                                       */
/* ------------------------------------------------------------------ */

// Un petit catalogue Médiciel (forme de parseMedicielExcel).
const CATALOGUE = [
  { code: '1001', produit: 'VALIUM 10MG CPR B/30', stockTotal: 0, prixAchatHT: 1500, prixVenteTTC: 2500, tva: '0', fournisseur: 'UBIPHARM' },
  { code: '1002', produit: 'VALIUM 10MG/2ML INJ B/6', stockTotal: 4, prixAchatHT: 3000, prixVenteTTC: 4500, tva: '0', fournisseur: 'UBIPHARM' },
  { code: '1003', produit: 'ALEPSAL 50 MG CPR B/30', stockTotal: 2, prixAchatHT: 0, prixVenteTTC: 6000, tva: '5', fournisseur: 'CHAMPEAUX' },
  { code: '1004', produit: 'ALEPSAL 15 MG CPR B/30', stockTotal: 0, prixAchatHT: 900, prixVenteTTC: 0, tva: '', fournisseur: 'CHAMPEAUX' },
  { code: '1005', produit: 'ÉZÉTIMIBE ZENTIVA 10MG B/90', stockTotal: 1, prixAchatHT: 8000, prixVenteTTC: 12000, tva: '0', fournisseur: '' },
]

describe('normalizeLabel', () => {
  test('majuscules, sans accents, ponctuation en espace, espaces réduits', () => {
    assert.equal(normalizeLabel('Valium 10mg/2ML Inj. B/6'), 'VALIUM 10MG 2ML INJ B 6')
    assert.equal(normalizeLabel('  éZétimibe   Zentiva  10MG '), 'EZETIMIBE ZENTIVA 10MG')
    assert.equal(normalizeLabel('H.E.C. pommade 25g'), 'H E C POMMADE 25G')
    assert.equal(normalizeLabel('PIVALONE 1% SUSP NASAL 10ML'), 'PIVALONE 1 SUSP NASAL 10ML')
  })
  test('vide ou absent → chaîne vide', () => {
    for (const v of [undefined, null, '', '   ', '///', '---']) assert.equal(normalizeLabel(v), '', String(v))
  })
  test('les dosages et conditionnements restent distincts', () => {
    assert.notEqual(normalizeLabel('ALEPSAL 50 MG'), normalizeLabel('ALEPSAL 15 MG'))
    assert.notEqual(normalizeLabel('X B/30'), normalizeLabel('X B/28'))
    assert.notEqual(normalizeLabel('X 25MG'), normalizeLabel('X 2,5MG'))
  })
})

describe('matchCatalogue', () => {
  const reclam = (over = {}) => claim({ type: 'livre_non_facture', code_mediciel: null, ...over })
  // codeDiffere (durcissement) : toujours présent, false quand il n'y a rien à signaler.
  const RIEN = { product: null, by: null, codeDiffere: false }

  test('par code : égal (espaces ignorés), même si le libellé est différent', () => {
    const r = matchCatalogue(reclam({ code_mediciel: ' 1003 ', designation: 'TOUT AUTRE NOM' }), CATALOGUE)
    assert.equal(r.by, 'code')
    assert.equal(r.product, CATALOGUE[2])
  })

  test('par code : le code gagne même si un autre produit a exactement le libellé', () => {
    const r = matchCatalogue(reclam({ code_mediciel: '1001', designation: 'VALIUM 10MG/2ML INJ B/6' }), CATALOGUE)
    assert.equal(r.by, 'code')
    assert.equal(r.product.code, '1001')
  })

  test('code numérique dans le catalogue, texte dans la réclamation', () => {
    const r = matchCatalogue(reclam({ code_mediciel: '42' }), [{ code: 42, produit: 'X' }])
    assert.equal(r.by, 'code')
  })

  test('par libellé : identique à la casse, aux accents, à la ponctuation et aux espaces près', () => {
    for (const designation of ['Valium 10MG CPR B/30', 'valium  10mg cpr b/30', 'VALIUM 10MG. CPR B 30', ' Valium 10mg cpr b-30 ']) {
      const r = matchCatalogue(reclam({ designation }), CATALOGUE)
      assert.equal(r.by, 'libelle', designation)
      assert.equal(r.product.code, '1001', designation)
    }
    const accent = matchCatalogue(reclam({ designation: 'ezetimibe zentiva 10mg b/90' }), CATALOGUE)
    assert.equal(accent.product.code, '1005')
  })

  test('un code inconnu retombe sur le libellé exact', () => {
    const r = matchCatalogue(reclam({ code_mediciel: '9999', designation: 'ALEPSAL 15 MG CPR B/30' }), CATALOGUE)
    assert.equal(r.by, 'libelle')
    assert.equal(r.product.code, '1004')
  })

  test('JAMAIS flou : deux Valium voisins ne se confondent pas', () => {
    const seulCpr = [CATALOGUE[0]]
    const seulInj = [CATALOGUE[1]]
    assert.deepEqual(matchCatalogue(reclam({ designation: 'VALIUM 10MG CPR B/30' }), seulInj), RIEN)
    assert.deepEqual(matchCatalogue(reclam({ designation: 'VALIUM 10MG/2ML INJ B/6' }), seulCpr), RIEN)
    // Même famille, autre dosage ou conditionnement, préfixe, mot en plus : aucun rapprochement.
    for (const designation of [
      'VALIUM 10MG',
      'VALIUM',
      'VALIUM 10MG CPR',
      'VALIUM 10MG CPR B/28',
      'VALIUM 5MG CPR B/30',
      'VALIUM 10MG CPR B/30 EXTRA',
      'ALEPSAL 15 MG',
      'ALEPSAL 150 MG CPR B/30',
      'EZETIMIBE ZENTIVA 10MG',
      'EZETIMIBE ZENTIVA 10MG B/30',
    ]) {
      assert.deepEqual(matchCatalogue(reclam({ designation }), CATALOGUE), RIEN, designation)
    }
  })

  test('les six produits du fichier Toko : aucun ne tombe sur un voisin', () => {
    const toko = ['Valium 10MG CPR B/30', 'Valium 10MG/2ML INJ B/6', 'H E C POMMADE 25G', 'PIVALONE 1% SUSP NASAL 10ML', 'EZETIMIBE ZENTIVA 10MG B/90', 'OZEMPIC 1MG INJ']
    const attendu = ['1001', '1002', null, null, '1005', null]
    toko.forEach((designation, i) => {
      const r = matchCatalogue(reclam({ designation }), CATALOGUE)
      assert.equal(r.product?.code ?? null, attendu[i], designation)
    })
  })

  test('ambigu : plusieurs produits de même libellé et de codes différents → rien', () => {
    const doublons = [
      { code: '1', produit: 'EFFERALGAN 500 B/16' },
      { code: '2', produit: 'Efferalgan 500 B/16' },
    ]
    assert.deepEqual(matchCatalogue(reclam({ designation: 'EFFERALGAN 500 B/16' }), doublons), RIEN)
    // Deux sans code non plus : on ne sait pas lequel c'est.
    const sansCode = [{ code: '', produit: 'X 1' }, { code: '', produit: 'X 1' }]
    assert.deepEqual(matchCatalogue(reclam({ designation: 'X 1' }), sansCode), RIEN)
    // Un avec code, un sans : ambigu aussi.
    const mixte = [{ code: '5', produit: 'X 1' }, { code: '', produit: 'X 1' }]
    assert.deepEqual(matchCatalogue(reclam({ designation: 'X 1' }), mixte), RIEN)
  })

  test('lignes en double du MÊME code (un produit listé par emplacement) : ce n’est pas une ambiguïté', () => {
    const cat = [
      { code: '77', produit: 'DOLIPRANE 1000 CPR B/8', stockTotal: 2 },
      { code: '77', produit: 'DOLIPRANE 1000 CPR B/8', stockTotal: 5 },
    ]
    const r = matchCatalogue(reclam({ designation: 'doliprane 1000 cpr b/8' }), cat)
    assert.equal(r.by, 'libelle')
    assert.equal(r.product, cat[0])
    assert.equal(matchCatalogue(reclam({ code_mediciel: '77' }), cat).by, 'code')
  })

  test('un seul produit sans code dans le catalogue : trouvé (c’est buildStockEntryProducts qui l’écartera)', () => {
    const r = matchCatalogue(reclam({ designation: 'X 1' }), [{ code: '', produit: 'X 1' }])
    assert.equal(r.by, 'libelle')
  })

  test('rien à comparer : entrées vides, absentes ou bancales, sans exception', () => {
    assert.deepEqual(matchCatalogue(reclam({ designation: 'X' }), []), RIEN)
    assert.deepEqual(matchCatalogue(reclam({ designation: 'X' }), undefined), RIEN)
    assert.deepEqual(matchCatalogue(reclam({ designation: 'X' }), null), RIEN)
    assert.deepEqual(matchCatalogue(reclam({ designation: 'X' }), 'texte'), RIEN)
    assert.deepEqual(matchCatalogue(null, CATALOGUE), RIEN)
    assert.deepEqual(matchCatalogue(undefined, CATALOGUE), RIEN)
    assert.deepEqual(matchCatalogue(reclam({ designation: '' }), CATALOGUE), RIEN)
    assert.deepEqual(matchCatalogue(reclam({ designation: '///' }), [{ code: '1', produit: '---' }]), RIEN)
    assert.equal(matchCatalogue(reclam({ designation: 'X' }), [null, undefined, {}, { code: '1' }, { produit: 'X' }]).by, 'libelle')
    assert.deepEqual(matchCatalogue(reclam({ code_mediciel: '', designation: 'Z' }), [null, {}]), RIEN)
  })

  test('ne modifie ni la réclamation ni le catalogue', () => {
    const c = reclam({ designation: 'Valium 10MG CPR B/30' })
    const avant = JSON.stringify([c, CATALOGUE])
    matchCatalogue(c, CATALOGUE)
    assert.equal(JSON.stringify([c, CATALOGUE]), avant)
  })
})

describe('proposePrices', () => {
  const produit = (over = {}) => ({ code: '1', produit: 'X', prixAchatHT: 1500, prixVenteTTC: 2500, tva: '5', ...over })

  test('prix du catalogue Médiciel : PA et PV, source « mediciel », TVA reprise', () => {
    assert.deepEqual(proposePrices(produit(), null), { paFcfa: 1500, pvFcfa: 2500, paSource: 'mediciel', pvSource: 'mediciel', tva: '5' })
  })

  test('le catalogue prime sur l’historique', () => {
    const r = proposePrices(produit(), { prix_revient_fcfa: 1800, prix_achat_fcfa: 1700 })
    assert.equal(r.paFcfa, 1500)
    assert.equal(r.paSource, 'mediciel')
  })

  test('PA absent du catalogue (0) : dernier prix de revient, puis dernier prix d’achat', () => {
    const sansPa = produit({ prixAchatHT: 0 })
    assert.deepEqual(proposePrices(sansPa, { prix_revient_fcfa: 1800, prix_achat_fcfa: 1700 }), {
      paFcfa: 1800, pvFcfa: 2500, paSource: 'historique', pvSource: 'mediciel', tva: '5',
    })
    assert.equal(proposePrices(sansPa, { prix_revient_fcfa: null, prix_achat_fcfa: 1700 }).paFcfa, 1700)
    assert.equal(proposePrices(sansPa, { prix_revient_fcfa: 0, prix_achat_fcfa: 1700 }).paFcfa, 1700)
    assert.equal(proposePrices(sansPa, { prix_achat_fcfa: 1700 }).paSource, 'historique')
  })

  test('aucun PA connu : null, sans source', () => {
    for (const hist of [null, undefined, {}, { prix_revient_fcfa: 0, prix_achat_fcfa: 0 }, { prix_revient_fcfa: -5 }, { prix_revient_fcfa: 'abc' }]) {
      const r = proposePrices(produit({ prixAchatHT: 0 }), hist)
      assert.equal(r.paFcfa, null)
      assert.equal(r.paSource, null)
      assert.equal(r.pvFcfa, 2500)
    }
  })

  test('PV : seulement le catalogue ; absent (0) → null', () => {
    const r = proposePrices(produit({ prixVenteTTC: 0 }), { prix_revient_fcfa: 1800 })
    assert.equal(r.pvFcfa, null)
    assert.equal(r.pvSource, null)
    assert.equal(proposePrices(produit({ prixVenteTTC: NaN })).pvFcfa, null)
    assert.equal(proposePrices(produit({ prixVenteTTC: -3 })).pvFcfa, null)
    assert.equal(proposePrices(produit({ prixVenteTTC: undefined })).pvFcfa, null)
  })

  test('arrondi à l’entier ; un prix qui s’arrondit à zéro ne compte pas', () => {
    assert.equal(proposePrices(produit({ prixAchatHT: 1500.6, prixVenteTTC: 2499.4 })).paFcfa, 1501)
    assert.equal(proposePrices(produit({ prixAchatHT: 1500.6, prixVenteTTC: 2499.4 })).pvFcfa, 2499)
    const r = proposePrices(produit({ prixAchatHT: 0.4 }), { prix_revient_fcfa: 1234.5 })
    assert.equal(r.paFcfa, 1235)
    assert.equal(r.paSource, 'historique')
    assert.equal(proposePrices(produit({ prixVenteTTC: 0.3 })).pvFcfa, null)
  })

  test('prix en texte (numeric renvoyé comme texte)', () => {
    assert.equal(proposePrices(produit({ prixAchatHT: 0 }), { prix_revient_fcfa: '1800.00' }).paFcfa, 1800)
  })

  test('sans produit : tout est null, même avec un historique', () => {
    const rien = { paFcfa: null, pvFcfa: null, paSource: null, pvSource: null, tva: null }
    assert.deepEqual(proposePrices(null, null), rien)
    assert.deepEqual(proposePrices(undefined, { prix_revient_fcfa: 1800 }), rien)
  })

  test('TVA absente → null', () => {
    assert.equal(proposePrices({ code: '1', prixAchatHT: 10, prixVenteTTC: 20 }).tva, null)
  })
})

describe('stockEntryReference', () => {
  test('RECL + AAMMJJ du jour local', () => {
    assert.equal(stockEntryReference(new Date(2026, 11, 15, 12)), 'RECL261215')
    assert.equal(stockEntryReference(new Date(2026, 0, 5, 12)), 'RECL260105')
    assert.equal(stockEntryReference(new Date(2105, 2, 9, 12)), 'RECL050309')
  })
  test('l’heure ne change pas le jour', () => {
    assert.equal(stockEntryReference(new Date(2026, 11, 15, 0, 0, 1)), 'RECL261215')
    assert.equal(stockEntryReference(new Date(2026, 11, 15, 23, 59, 59)), 'RECL261215')
    assert.equal(stockEntryReference(new Date(2026, 11, 14, 23, 59, 59)), 'RECL261214')
  })
  test('suffixe facultatif, jamais plus de 20 caractères au total', () => {
    assert.equal(stockEntryReference(new Date(2026, 11, 15, 12), '-2'), 'RECL261215-2')
    assert.equal(stockEntryReference(new Date(2026, 11, 15, 12), ' B '), 'RECL261215B')
    assert.equal(stockEntryReference(new Date(2026, 11, 15, 12), null), 'RECL261215')
    assert.equal(stockEntryReference(new Date(2026, 11, 15, 12), undefined), 'RECL261215')
    const long = stockEntryReference(new Date(2026, 11, 15, 12), 'X'.repeat(50))
    assert.equal(long.length, 20)
    assert.ok(long.startsWith('RECL261215X'))
  })
  test('date absente ou illisible : pas d’exception', () => {
    assert.match(stockEntryReference(), /^RECL\d{6}$/)
    assert.match(stockEntryReference(new Date('x')), /^RECL\d{6}$/)
    assert.match(stockEntryReference(null), /^RECL\d{6}$/)
  })
  test('jour calendaire local, dans tous les fuseaux (sous-processus avec TZ)', () => {
    const script = `
      import { stockEntryReference } from ${JSON.stringify(new URL('./reclamations.js', import.meta.url).href)}
      console.log(JSON.stringify([
        stockEntryReference(new Date(2026, 11, 15, 0, 5)),
        stockEntryReference(new Date(2026, 11, 15, 23, 55)),
        stockEntryReference(new Date(2026, 2, 29, 12)),
        stockEntryReference(new Date(2026, 9, 25, 12), '-1'),
      ]))
    `
    for (const tz of ['Europe/Paris', 'Africa/Abidjan', 'America/Los_Angeles', 'Pacific/Auckland']) {
      const sortie = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ: tz }, encoding: 'utf8' })
      assert.deepEqual(JSON.parse(sortie), ['RECL261215', 'RECL261215', 'RECL260329', 'RECL261025-1'], `fuseau ${tz}`)
    }
  })
})

describe('buildStockEntryProducts', () => {
  const livre = (over = {}) => claim({ id: 31, type: 'livre_non_facture', designation: 'Valium 10MG CPR B/30', quantite: 20, ...over })
  const item = (over = {}) => ({ claim: livre(), product: CATALOGUE[0], paFcfa: 1500, pvFcfa: 2500, ...over })

  test('un item complet → une ligne au format de generateXlsxBlob', () => {
    const { products, ignored } = buildStockEntryProducts([item()])
    assert.deepEqual(ignored, [])
    assert.deepEqual(products, [
      { codeMediciel: '1001', libelle: 'VALIUM 10MG CPR B/30', qtyOrdered: 20, qtyDelivered: 20, paCfa: 1500, pvPublic: 2500, tva: '0' },
    ])
  })

  test('quantité de l’item (si donnée) plutôt que celle de la réclamation', () => {
    assert.equal(buildStockEntryProducts([item({ quantite: 5 })]).products[0].qtyDelivered, 5)
    assert.equal(buildStockEntryProducts([item({ quantite: '5' })]).products[0].qtyDelivered, 5)
    assert.equal(buildStockEntryProducts([item({ quantite: null })]).products[0].qtyDelivered, 20)
    assert.equal(buildStockEntryProducts([item({ quantite: '' })]).products[0].qtyDelivered, 20)
  })

  test('prix saisis à la main en texte, arrondis à l’entier', () => {
    const { products } = buildStockEntryProducts([item({ paFcfa: '1 500,4', pvFcfa: '2500' })])
    assert.equal(products[0].paCfa, 1500)
    assert.equal(products[0].pvPublic, 2500)
  })

  test('les autres vont dans « ignored » avec la raison, en français courant', () => {
    const cas = [
      [item({ product: null }), 'Le produit Médiciel n’est pas choisi.'],
      [item({ product: { code: '', produit: 'X' } }), 'Ce produit n’a pas de code Médiciel.'],
      [item({ product: { produit: 'X' } }), 'Ce produit n’a pas de code Médiciel.'],
      [item({ paFcfa: null }), 'Le prix d’achat manque.'],
      [item({ paFcfa: 0 }), 'Le prix d’achat manque.'],
      [item({ pvFcfa: null }), 'Le prix de vente manque.'],
      [item({ pvFcfa: '' }), 'Le prix de vente manque.'],
      [item({ pvFcfa: 'abc' }), 'Le prix de vente manque.'],
      [item({ pvFcfa: -5 }), 'Le prix de vente manque.'],
      [item({ paFcfa: null, pvFcfa: null }), 'Les prix d’achat et de vente manquent.'],
      [item({ quantite: 'abc' }), 'La quantité n’est pas valide.'],
      [item({ quantite: 0 }), 'La quantité n’est pas valide.'],
      [item({ quantite: 200000 }), 'La quantité n’est pas valide.'],
      [item({ claim: livre({ type: 'facture_non_livre' }) }), 'Ce n’est pas un produit livré non facturé.'],
      [{ product: CATALOGUE[0], paFcfa: 1, pvFcfa: 2 }, 'Il manque la réclamation.'],
      [null, 'Il manque la réclamation.'],
    ]
    const { products, ignored } = buildStockEntryProducts(cas.map(([i]) => i))
    assert.deepEqual(products, [])
    assert.deepEqual(ignored.map((x) => x.raison), cas.map(([, raison]) => raison))
    // Chaque item ignoré est rendu tel quel (l'écran peut l'afficher).
    ignored.forEach((x, i) => assert.equal(x.item, cas[i][0]))
  })

  test('mélange : les bons passent, les mauvais sont signalés, l’ordre est gardé', () => {
    const a = item({ claim: livre({ id: 1, designation: 'A' }) })
    const b = item({ claim: livre({ id: 2, designation: 'B' }), paFcfa: null })
    const c = item({ claim: livre({ id: 3, designation: 'C' }), product: CATALOGUE[1], paFcfa: 3000, pvFcfa: 4500 })
    const { products, ignored } = buildStockEntryProducts([a, b, c])
    assert.deepEqual(products.map((p) => p.codeMediciel), ['1001', '1002'])
    assert.deepEqual(ignored.map((x) => x.item.claim.id), [2])
  })

  test('libellé : celui de Médiciel, sinon la désignation de la réclamation ; TVA vide si inconnue', () => {
    const { products } = buildStockEntryProducts([item({ product: { code: '9', produit: '', prixAchatHT: 1 } })])
    assert.equal(products[0].libelle, 'Valium 10MG CPR B/30')
    assert.equal(products[0].tva, '')
  })

  test('liste vide ou absente', () => {
    assert.deepEqual(buildStockEntryProducts([]), { products: [], ignored: [] })
    assert.deepEqual(buildStockEntryProducts(undefined), { products: [], ignored: [] })
  })

  test('le résultat se lit dans le fichier Médiciel existant (generateXlsxBlob) : colonnes et valeurs', async () => {
    const reference = stockEntryReference(new Date(2026, 11, 15, 12))
    const { products } = buildStockEntryProducts([
      item(),
      item({ claim: livre({ id: 32, quantite: 21 }), product: CATALOGUE[1], paFcfa: 3000, pvFcfa: 4500 }),
      item({ claim: livre({ id: 33, quantite: 2 }), product: CATALOGUE[2], paFcfa: 7000, pvFcfa: 6000 }),
    ])
    const { noms, lignes } = await lireXlsx(generateXlsxBlob(products, reference, ''))
    assert.deepEqual(noms, ['Facture'])
    assert.equal(lignes.length, 4)
    assert.deepEqual(lignes[0].slice(0, 12), ['Etablissement', 'N° Facture', 'N° ligne', 'CIP/EAN13', 'Libellé du produit', 'Qté commandée', 'Qté UG', 'Qté livrée', 'Prix de cession', 'Prix public', 'N° commande', 'Tva'])
    assert.deepEqual(lignes[1].slice(0, 10), ['YOP', 'RECL261215', 1, '1001', 'VALIUM 10MG CPR B/30', 20, 0, 20, 1500, 2500])
    assert.deepEqual(lignes[2].slice(0, 10), ['YOP', 'RECL261215', 2, '1002', 'VALIUM 10MG/2ML INJ B/6', 21, 0, 21, 3000, 4500])
    assert.equal(lignes[3][11], 5) // TVA « 5 » du catalogue
    assert.ok(Number.isInteger(lignes[3][8]) && Number.isInteger(lignes[3][9]))
  })
})

describe('stockEntryTotals', () => {
  const livre = (over = {}) => claim({ type: 'livre_non_facture', quantite: 20, ...over })
  const it = (over = {}) => ({ claim: livre(), product: CATALOGUE[0], paFcfa: 1500, pvFcfa: 2500, ...over })

  test('unités, valeur d’achat, valeur de vente (FCFA entiers), lignes retenues', () => {
    const t = stockEntryTotals([it(), it({ claim: livre({ quantite: 5 }), paFcfa: 2000, pvFcfa: 3000 })])
    assert.deepEqual(t, { lignes: 2, ignorees: 0, unites: 25, valeurAchatFcfa: 40000, valeurVenteFcfa: 65000, nbSansPrix: 0 })
  })

  test('items sans prix : écartés, comptés à part, ni leurs unités ni leur valeur ne comptent', () => {
    const t = stockEntryTotals([
      it(),
      it({ claim: livre({ quantite: 3 }), paFcfa: 100, pvFcfa: null }), // PA seul
      it({ claim: livre({ quantite: 4 }), paFcfa: null, pvFcfa: null }), // aucun
    ])
    assert.deepEqual(t, { lignes: 1, ignorees: 2, unites: 20, valeurAchatFcfa: 30000, valeurVenteFcfa: 50000, nbSansPrix: 2 })
  })

  test('quantité de l’item prioritaire ; quantité illisible : l’item est écarté (ni unités ni valeur)', () => {
    assert.equal(stockEntryTotals([it({ quantite: 2 })]).unites, 2)
    assert.equal(stockEntryTotals([it({ quantite: 2 })]).valeurAchatFcfa, 3000)
    const t = stockEntryTotals([it({ claim: livre({ quantite: 'x' }) })])
    assert.deepEqual(t, { lignes: 0, ignorees: 1, unites: 0, valeurAchatFcfa: 0, valeurVenteFcfa: 0, nbSansPrix: 0 })
  })

  test('prix en texte ; résultat toujours entier', () => {
    const t = stockEntryTotals([it({ claim: livre({ quantite: 3 }), paFcfa: '3', pvFcfa: '1 001,4' })])
    assert.equal(t.valeurAchatFcfa, 9)
    assert.equal(t.valeurVenteFcfa, 3003)
    assert.equal(t.unites, 3)
    assert.ok(Number.isInteger(t.valeurAchatFcfa) && Number.isInteger(t.valeurVenteFcfa))
  })

  test('liste vide, absente ou avec des éléments vides (sans réclamation : écartés, et sans prix)', () => {
    const zero = { lignes: 0, ignorees: 0, unites: 0, valeurAchatFcfa: 0, valeurVenteFcfa: 0, nbSansPrix: 0 }
    assert.deepEqual(stockEntryTotals([]), zero)
    assert.deepEqual(stockEntryTotals(undefined), zero)
    assert.deepEqual(stockEntryTotals([null, {}]), { ...zero, ignorees: 2, nbSansPrix: 2 })
  })
})

describe('buildMisEnStockEvent', () => {
  const livre = (over = {}) => claim({ id: 9, type: 'livre_non_facture', designation: 'Valium 10MG CPR B/30', quantite: 20, ...over })
  const item = (over = {}) => ({ claim: livre(), product: CATALOGUE[0], paFcfa: 1500, pvFcfa: 2500, ...over })

  test('payload complet et note en français', () => {
    const { reclamationId, payload } = buildMisEnStockEvent(item(), { reference: ' RECL261215 ', saisiPar: ' Awa ' })
    assert.equal(reclamationId, 9)
    assert.deepEqual(payload, {
      event: 'mis_en_stock',
      bl_reference: 'RECL261215',
      quantite: 20,
      prix_achat_fcfa: 1500,
      prix_vente_fcfa: 2500,
      note: 'Mis en stock (fichier RECL261215) : produit Médiciel « VALIUM 10MG CPR B/30 » (code 1001), PA 1 500 F, PV 2 500 F',
      saisi_par: 'Awa',
    })
  })

  test('grands prix : espaces entre les milliers ; prix saisis en texte arrondis', () => {
    const { payload } = buildMisEnStockEvent(item({ paFcfa: '1 234 567,4', pvFcfa: 9999999 }), { reference: 'R' })
    assert.equal(payload.prix_achat_fcfa, 1234567)
    assert.match(payload.note, /PA 1 234 567 F, PV 9 999 999 F/)
  })

  test('le payload passe tel quel dans buildEventRows / addEvent', () => {
    const { reclamationId, payload } = buildMisEnStockEvent(item(), { reference: 'RECL261215' })
    const { rows, errors } = buildEventRows([reclamationId], payload)
    assert.deepEqual(errors, [])
    assert.deepEqual(rows, [{ reclamation_id: 9, ...payload }])
  })

  test('quantité de l’item si donnée (la même que dans le fichier)', () => {
    assert.equal(buildMisEnStockEvent(item({ quantite: 5 }), { reference: 'R' }).payload.quantite, 5)
  })

  test('erreurs claires : autre type, référence, produit, quantité, prix', () => {
    const ref = { reference: 'RECL261215' }
    assert.throws(() => buildMisEnStockEvent(item({ claim: livre({ type: 'facture_non_livre' }) }), ref), /livrés non facturés/)
    assert.throws(() => buildMisEnStockEvent(item({ claim: livre({ type: undefined }) }), ref), /livrés non facturés/)
    assert.throws(() => buildMisEnStockEvent(item(), { reference: '' }), /référence du fichier/)
    assert.throws(() => buildMisEnStockEvent(item(), { reference: '  ' }), /référence du fichier/)
    assert.throws(() => buildMisEnStockEvent(item(), {}), /référence du fichier/)
    assert.throws(() => buildMisEnStockEvent(item()), /référence du fichier/)
    assert.throws(() => buildMisEnStockEvent(item({ product: null }), ref), /Choisissez le produit/)
    assert.throws(() => buildMisEnStockEvent(item({ product: { produit: 'X', code: ' ' } }), ref), /Choisissez le produit/)
    assert.throws(() => buildMisEnStockEvent(item({ quantite: 'abc' }), ref), /quantité/)
    assert.throws(() => buildMisEnStockEvent(item({ paFcfa: null }), ref), /prix d’achat ou le prix de vente/)
    assert.throws(() => buildMisEnStockEvent(item({ pvFcfa: 0 }), ref), /prix d’achat ou le prix de vente/)
    assert.throws(() => buildMisEnStockEvent(item({ pvFcfa: 'abc' }), ref), /prix d’achat ou le prix de vente/)
    assert.throws(() => buildMisEnStockEvent({}, ref), /Aucune réclamation/)
    assert.throws(() => buildMisEnStockEvent(null, ref), /Aucune réclamation/)
    assert.throws(() => buildMisEnStockEvent(undefined), /Aucune réclamation/)
  })

  test('prix au-delà de la borne ou référence trop longue : refusé avec un message clair', () => {
    assert.throws(() => buildMisEnStockEvent(item({ paFcfa: 100000001 }), { reference: 'R' }), /trop grand/)
    assert.doesNotThrow(() => buildMisEnStockEvent(item({ paFcfa: 100000000 }), { reference: 'R' }))
    assert.throws(() => buildMisEnStockEvent(item(), { reference: 'R'.repeat(201) }), /trop long/)
  })

  test('note : jamais plus de 1 000 caractères, nom de la personne tronqué à 100', () => {
    const { payload } = buildMisEnStockEvent(item({ product: { ...CATALOGUE[0], produit: 'Z'.repeat(2000) } }), { reference: 'R', saisiPar: 'N'.repeat(300) })
    assert.equal(payload.note.length, 1000)
    assert.equal(payload.saisi_par.length, 100)
    assert.deepEqual(buildEventRows([1], payload).errors, [])
  })

  test('libellé de la note : celui de Médiciel, sinon la désignation de la réclamation', () => {
    const { payload } = buildMisEnStockEvent(item({ product: { code: '9', produit: '' } }), { reference: 'R' })
    assert.match(payload.note, /« Valium 10MG CPR B\/30 » \(code 9\)/)
  })
})

describe('buildEventRows : événements « deduit » et « mis_en_stock »', () => {
  const COLONNES_ETAPE_1 = ['bl_reference', 'event', 'note', 'quantite', 'reclamation_id', 'saisi_par']

  test('deduit : le montant (texte à la française accepté) est écrit en nombre', () => {
    const { rows, errors } = buildEventRows([3, 4], { event: 'deduit', bl_reference: ' F-9 ', montant_eur: '12,5', note: ' n ', saisi_par: 'Awa', quantite: 2 })
    assert.deepEqual(errors, [])
    assert.deepEqual(rows, [
      { reclamation_id: 3, event: 'deduit', bl_reference: 'F-9', quantite: 2, note: 'n', saisi_par: 'Awa', montant_eur: 12.5 },
      { reclamation_id: 4, event: 'deduit', bl_reference: 'F-9', quantite: 2, note: 'n', saisi_par: 'Awa', montant_eur: 12.5 },
    ])
    assert.equal(typeof rows[0].montant_eur, 'number')
  })

  test('deduit : exige la facture ET le montant', () => {
    assert.match(buildEventRows([1], { event: 'deduit', montant_eur: 5 }).errors.join(' '), /numéro de la facture/)
    assert.match(buildEventRows([1], { event: 'deduit', bl_reference: '  ', montant_eur: 5 }).errors.join(' '), /numéro de la facture/)
    assert.match(buildEventRows([1], { event: 'deduit', bl_reference: 'F' }).errors.join(' '), /Indiquez le montant/)
    for (const vide of [undefined, null, '', '   ']) {
      assert.match(buildEventRows([1], { event: 'deduit', bl_reference: 'F', montant_eur: vide }).errors.join(' '), /Indiquez le montant/, String(vide))
    }
    const deux = buildEventRows([1], { event: 'deduit' })
    assert.equal(deux.errors.length, 2)
    assert.deepEqual(deux.rows, [])
  })

  test('deduit : bornes du montant (≥ 0, ≤ 100 000 000), même plafond que le CHECK SQL', () => {
    const essai = (m) => buildEventRows([1], { event: 'deduit', bl_reference: 'F', montant_eur: m })
    assert.deepEqual(essai(0).errors, [])
    assert.deepEqual(essai('0').errors, [])
    assert.deepEqual(essai(100000000).errors, [])
    assert.deepEqual(essai('100000000').errors, [])
    assert.deepEqual(essai(0.0001).errors, [])
    assert.match(essai(100000000.01).errors.join(' '), /trop grand/)
    assert.match(essai('100 000 001').errors.join(' '), /trop grand/)
    for (const mauvais of [-1, '-1', -0.01, NaN, Infinity, -Infinity, 'abc', '12 €', '1.234,5', '1e3', true, false, {}, [], [5]]) {
      const { errors, rows } = essai(mauvais)
      assert.match(errors.join(' '), /montant à déduire n’est pas valide/, String(mauvais))
      assert.deepEqual(rows, [], String(mauvais))
    }
  })

  test('deduit : un zéro négatif est enregistré comme 0', () => {
    const { rows } = buildEventRows([1], { event: 'deduit', bl_reference: 'F', montant_eur: -0 })
    assert.ok(Object.is(rows[0].montant_eur, 0))
  })

  test('montant refusé pour tout autre événement', () => {
    for (const event of ['relance', 'confirme', 'regle', 'annule', 'mis_en_stock']) {
      const { errors, rows } = buildEventRows([1], { event, bl_reference: 'F', montant_eur: 5 })
      assert.match(errors.join(' '), /qu’avec une déduction/, event)
      assert.deepEqual(rows, [], event)
    }
    // Même un 0 : c'est une valeur fournie.
    assert.ok(buildEventRows([1], { event: 'relance', montant_eur: 0 }).errors.length > 0)
    // Absent / null / vide = rien de fourni.
    for (const vide of [undefined, null, '', '  ']) assert.deepEqual(buildEventRows([1], { event: 'relance', montant_eur: vide }).errors, [], String(vide))
  })

  test('mis_en_stock : exige la référence du fichier ; prix facultatifs (null si absents)', () => {
    assert.match(buildEventRows([1], { event: 'mis_en_stock' }).errors.join(' '), /référence du fichier/)
    assert.match(buildEventRows([1], { event: 'mis_en_stock', bl_reference: '   ' }).errors.join(' '), /référence du fichier/)
    const { rows, errors } = buildEventRows([5], { event: 'mis_en_stock', bl_reference: 'RECL261215' })
    assert.deepEqual(errors, [])
    assert.deepEqual(rows, [{ reclamation_id: 5, event: 'mis_en_stock', bl_reference: 'RECL261215', quantite: null, note: null, saisi_par: null, prix_achat_fcfa: null, prix_vente_fcfa: null }])
  })

  test('mis_en_stock : prix d’achat et de vente (texte accepté), bornes ≥ 0 et ≤ 100 000 000', () => {
    const ok = buildEventRows([5], { event: 'mis_en_stock', bl_reference: 'R', prix_achat_fcfa: '1 500', prix_vente_fcfa: 2500, quantite: 20 })
    assert.deepEqual(ok.errors, [])
    assert.equal(ok.rows[0].prix_achat_fcfa, 1500)
    assert.equal(ok.rows[0].prix_vente_fcfa, 2500)
    assert.equal(ok.rows[0].quantite, 20)
    const essai = (champ, v) => buildEventRows([5], { event: 'mis_en_stock', bl_reference: 'R', [champ]: v })
    for (const champ of ['prix_achat_fcfa', 'prix_vente_fcfa']) {
      assert.deepEqual(essai(champ, 0).errors, [])
      assert.deepEqual(essai(champ, 100000000).errors, [])
      assert.match(essai(champ, 100000001).errors.join(' '), /trop grand/)
      for (const mauvais of [-1, NaN, Infinity, 'abc', '1.234,5', true, {}]) {
        assert.match(essai(champ, mauvais).errors.join(' '), /n’est pas valide/, `${champ} ${String(mauvais)}`)
      }
    }
    // Un seul des deux prix.
    const seul = buildEventRows([5], { event: 'mis_en_stock', bl_reference: 'R', prix_achat_fcfa: 100 })
    assert.equal(seul.rows[0].prix_achat_fcfa, 100)
    assert.equal(seul.rows[0].prix_vente_fcfa, null)
  })

  test('prix refusés pour tout autre événement', () => {
    for (const event of ['relance', 'confirme', 'regle', 'annule', 'deduit']) {
      for (const champ of ['prix_achat_fcfa', 'prix_vente_fcfa']) {
        const payload = { event, bl_reference: 'F', montant_eur: 5, [champ]: 100 }
        const { errors, rows } = buildEventRows([1], payload)
        assert.match(errors.join(' '), /qu’avec une mise en stock/, `${event} ${champ}`)
        assert.deepEqual(rows, [], `${event} ${champ}`)
      }
    }
    for (const vide of [undefined, null, '', '  ']) {
      assert.deepEqual(buildEventRows([1], { event: 'regle', prix_achat_fcfa: vide, prix_vente_fcfa: vide }).errors, [], String(vide))
    }
  })

  test('relance / confirme / regle / annule : exactement les 6 colonnes de l’étape 1, rien de plus', () => {
    for (const event of ['relance', 'confirme', 'regle', 'annule']) {
      const { rows, errors } = buildEventRows([1], { event, bl_reference: 'F-77', note: 'x', saisi_par: 'Awa', quantite: 3, montant_eur: null, prix_achat_fcfa: '', prix_vente_fcfa: undefined })
      assert.deepEqual(errors, [], event)
      assert.deepEqual(Object.keys(rows[0]).sort(), COLONNES_ETAPE_1, event)
    }
    const dedu = buildEventRows([1], { event: 'deduit', bl_reference: 'F', montant_eur: 1 }).rows[0]
    assert.deepEqual(Object.keys(dedu).sort(), [...COLONNES_ETAPE_1, 'montant_eur'].sort())
    const stock = buildEventRows([1], { event: 'mis_en_stock', bl_reference: 'F' }).rows[0]
    assert.deepEqual(Object.keys(stock).sort(), [...COLONNES_ETAPE_1, 'prix_achat_fcfa', 'prix_vente_fcfa'].sort())
  })

  test('toutes les lignes d’un même appel ont les mêmes colonnes (insertion en bloc)', () => {
    const { rows } = buildEventRows([1, 2, 3], { event: 'mis_en_stock', bl_reference: 'R', prix_achat_fcfa: 10 })
    assert.equal(rows.length, 3)
    for (const r of rows) assert.deepEqual(Object.keys(r).sort(), Object.keys(rows[0]).sort())
  })

  test('événement inconnu avec un montant : les deux problèmes sont signalés, aucune ligne', () => {
    const { rows, errors } = buildEventRows([1], { event: 'supprime', montant_eur: 5 })
    assert.deepEqual(rows, [])
    assert.ok(errors.some((e) => /pas reconnu/.test(e)))
    assert.ok(errors.some((e) => /qu’avec une déduction/.test(e)))
  })

  test('paramètres absents ou nuls : erreur claire, pas d’exception', () => {
    assert.ok(buildEventRows([1]).errors.length > 0)
    assert.ok(buildEventRows([1], null).errors.length > 0)
    assert.ok(buildEventRows().errors.length > 0)
  })

  test('les erreurs de l’étape 1 restent signalées avec les nouveaux événements', () => {
    assert.ok(buildEventRows([0], { event: 'deduit', bl_reference: 'F', montant_eur: 5 }).errors.length > 0)
    assert.ok(buildEventRows([1], { event: 'deduit', bl_reference: 'F', montant_eur: 5, quantite: -1 }).errors.length > 0)
    assert.ok(buildEventRows([1], { event: 'deduit', bl_reference: 'F'.repeat(201), montant_eur: 5 }).errors.length > 0)
    assert.ok(buildEventRows([1], { event: 'mis_en_stock', bl_reference: 'F', note: 'x'.repeat(1001) }).errors.length > 0)
  })
})

describe('generateDeductionXlsxBlob', () => {
  const lignesD = () => [
    { claim: claim({ id: 1, supplier_name: 'Champeaux', type: 'facture_non_livre', designation: 'ALEPSAL 50 MG', quantite: 2, prix_eur: 2.145, bl_reference: '260016393', date_constat: iso(30) }) },
    { claim: claim({ id: 2, type: 'facture_non_livre', designation: 'LA POSTE PRODUIT', quantite: 3, prix_eur: null, bl_reference: 'F-2', date_constat: iso(90) }), unitPriceEur: '1,5' },
    { claim: claim({ id: 3, type: 'facture_non_livre', designation: 'SANS PRIX', quantite: 1, prix_eur: null, bl_reference: 'F-3', date_constat: iso(10) }) },
  ]
  const meta = { supplier: 'Champeaux', blReference: '260018000', date: '15/12/2026', taux: 655.957 }

  test('feuille « Déductions » : en-tête, facture, date, lignes (plus anciennes d’abord), total', async () => {
    const blob = generateDeductionXlsxBlob(lignesD(), meta)
    assert.ok(blob instanceof Blob)
    assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    const { noms, lignes } = await lireXlsx(blob)
    assert.deepEqual(noms, ['Déductions'])
    assert.deepEqual(lignes[0], ['Fournisseur', 'Champeaux'])
    assert.deepEqual(lignes[1], ['Facture sur laquelle on déduit', '260018000'])
    assert.deepEqual(lignes[2], ['Date', '15/12/2026'])
    assert.equal(lignes[3][0], 'Usage')
    assert.deepEqual(lignes[4], ['Taux (1 € en FCFA)', 655.957])
    assert.deepEqual(lignes[5], ['Lignes sans prix (non comptées)', 1])
    assert.deepEqual(lignes[6], [])
    assert.deepEqual(lignes[7], ['Quantité', 'Désignation', 'Facture d’origine', 'Constaté le', 'Prix unitaire € HT', 'Montant € HT'])
    assert.deepEqual(lignes[8], [3, 'LA POSTE PRODUIT', 'F-2', formatDateFr(iso(90)), 1.5, 4.5]) // prix saisi
    assert.deepEqual(lignes[9], [2, 'ALEPSAL 50 MG', '260016393', formatDateFr(iso(30)), 2.145, 4.29])
    assert.deepEqual(lignes[10], [1, 'SANS PRIX', 'F-3', formatDateFr(iso(10))]) // ni prix ni montant
    assert.deepEqual(lignes[11], ['TOTAL', '', '', '', '', 8.79])
    assert.deepEqual(lignes[12], ['TOTAL en FCFA (au taux ci-dessus)', '', '', '', '', Math.round(8.79 * 655.957)])
    assert.equal(lignes.length, 13)
  })

  test('c’est un fichier INTERNE : il contient les prix (contrairement à celui du fournisseur)', async () => {
    const { lignes } = await lireXlsx(generateDeductionXlsxBlob(lignesD(), meta))
    const texte = JSON.stringify(lignes)
    assert.ok(texte.includes('2.145'))
    assert.match(texte, /Document interne/)
  })

  test('sans taux : ni ligne de taux, ni total en FCFA', async () => {
    for (const taux of [undefined, null, 0, 'abc']) {
      const { lignes } = await lireXlsx(generateDeductionXlsxBlob(lignesD(), { ...meta, taux }))
      const texte = JSON.stringify(lignes)
      assert.ok(!/Taux|FCFA/.test(texte), String(taux))
      assert.deepEqual(lignes[lignes.length - 1], ['TOTAL', '', '', '', '', 8.79])
    }
  })

  test('sans ligne sans prix : pas de mention « sans prix »', async () => {
    const { lignes } = await lireXlsx(generateDeductionXlsxBlob(lignesD().slice(0, 2), meta))
    assert.ok(!/sans prix/i.test(JSON.stringify(lignes)))
  })

  test('liste vide, absente ou meta absente : en-têtes et total à zéro, date du jour par défaut', async () => {
    const { lignes } = await lireXlsx(generateDeductionXlsxBlob([], { today: TODAY }))
    assert.deepEqual(lignes[0], ['Fournisseur'])
    assert.deepEqual(lignes[2], ['Date', '15/12/2026'])
    assert.deepEqual(lignes[lignes.length - 1], ['TOTAL', '', '', '', '', 0])
    assert.doesNotThrow(() => generateDeductionXlsxBlob(undefined))
    assert.doesNotThrow(() => generateDeductionXlsxBlob([null, {}], undefined))
  })

  test('les totaux du fichier coïncident avec deductionTotals', async () => {
    const items = lignesD()
    const { lignes } = await lireXlsx(generateDeductionXlsxBlob(items, meta))
    const t = deductionTotals(items, meta.taux)
    assert.equal(lignes[11][5], t.montantEur)
    assert.equal(lignes[12][5], t.montantFcfa)
  })

  test('ne modifie pas la liste reçue', () => {
    const entree = lignesD()
    const ids = entree.map((i) => i.claim.id)
    generateDeductionXlsxBlob(entree, meta)
    assert.deepEqual(entree.map((i) => i.claim.id), ids)
  })
})

describe('étape 3 : les vraies réclamations de production (15/12/2026)', () => {
  // Reconstitution des 15 réclamations « à vérifier » : aucune n'est candidate
  // à une décision avant confirmation.
  const reprise = (over) => claim({ statut: 'a_verifier', origine: 'reprise', prix_eur: null, code_mediciel: null, ...over })
  const laPoste = Array.from({ length: 7 }, (_, i) => reprise({ id: 100 + i, supplier_name: 'La Poste', type: 'facture_non_livre', designation: `PRODUIT ${i}`, quantite: 2, date_constat: '2025-10-21' }))
  const tokoNoms = ['Valium 10MG CPR B/30', 'Valium 10MG/2ML INJ B/6', 'H E C POMMADE 25G', 'PIVALONE 1% SUSP NASAL 10ML', 'EZETIMIBE ZENTIVA 10MG B/90', 'OZEMPIC 1MG INJ']
  const toko = tokoNoms.map((designation, i) => reprise({ id: 200 + i, supplier_name: 'Toko', type: 'livre_non_facture', designation, quantite: 1, date_constat: '2025-10-21' }))
  const champeaux = [
    reprise({ id: 300, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'facture_non_livre', designation: 'ALEPSAL 50 MG', code_mediciel: '3002229', prix_eur: 2.145, quantite: 2, date_constat: '2026-11-18' }),
    reprise({ id: 301, supplier_name: 'PHARMACIE DE CHAMPEAUX', type: 'livre_non_facture', designation: 'ALEPSAL 15 MG', quantite: 2, date_constat: '2026-11-18' }),
  ]
  const toutes = [...laPoste, ...toko, ...champeaux]

  test('toutes « à vérifier » : à confirmer d’abord, rien à déduire ni à mettre en stock', () => {
    assert.equal(toutes.length, 15)
    const s = alertsSummary(toutes, TODAY)
    assert.equal(s.aVerifier, 15)
    assert.equal(s.total, 15)
    assert.deepEqual(s.aDeduire, { count: 0, unites: 0, montantEur: 0, nbSansPrix: 0 })
    assert.deepEqual(s.aMettreEnStock, { count: 0, unites: 0 })
    assert.deepEqual(claimsToDeduct(toutes, null, TODAY), [])
    assert.deepEqual(claimsToStock(toutes, null, TODAY), [])
    assert.equal(claimsToConfirm(toutes, null).length, 15)
    assert.equal(claimsToConfirm(toutes, 'la poste').length, 7)
    assert.equal(claimsToConfirm(toutes, 'TOKO').length, 6)
    assert.equal(claimsToConfirm(toutes, 'champeaux').length, 0) // le nom complet est « PHARMACIE DE CHAMPEAUX »
    assert.equal(claimsToConfirm(toutes, 'Pharmacie de Champeaux').length, 2)
  })

  test('une fois confirmées (ouvertes), les anciennes passent en « à déduire » / « à mettre en stock »', () => {
    const confirmees = toutes.map((c) => ({ ...c, statut: 'ouverte' }))
    const s = alertsSummary(confirmees, TODAY)
    // La Poste (7 lignes × 2 u) et Toko (6 lignes de 1 u) ont plus de 60 jours ; Champeaux (27 jours) non.
    assert.equal(s.aDeduire.count, 7)
    assert.equal(s.aDeduire.unites, 14)
    assert.equal(s.aDeduire.nbSansPrix, 7)
    assert.equal(s.aDeduire.montantEur, 0)
    assert.equal(s.aMettreEnStock.count, 6)
    assert.equal(s.aMettreEnStock.unites, 6)
    assert.equal(s.aRelancer, 0)
    assert.equal(s.aTrancher, 13)
    // Prix inconnu : la déduction n'est possible qu'avec un prix saisi.
    const [premiere] = claimsToDeduct(confirmees, 'La Poste', TODAY)
    assert.equal(deductionAmount(premiere).montantEur, null)
    assert.equal(deductionAmount(premiere, '1,5').montantEur, 3)
  })

  test('Toko sans code : le catalogue retrouve les Valium par libellé exact, jamais l’un pour l’autre', () => {
    const trouves = toko.map((c) => matchCatalogue(c, CATALOGUE).product?.code ?? null)
    assert.deepEqual(trouves, ['1001', '1002', null, null, '1005', null])
  })
})

/* ------------------------------------------------------------------ */
/* Durcissement : 8 points relevés par le contrôle croisé (15/12/2026)  */
/* ------------------------------------------------------------------ */

describe('durcissement 1 : statut vérifié avant une décision (déduit / mis en stock)', () => {
  const fnl = (over = {}) => claim({ id: 7, type: 'facture_non_livre', designation: 'ALEPSAL 50 MG', quantite: 2, prix_eur: 2.145, ...over })
  const lnf = (over = {}) => claim({ id: 9, type: 'livre_non_facture', designation: 'Valium 10MG CPR B/30', quantite: 20, ...over })
  const itemStock = (over = {}) => ({ claim: lnf(), product: CATALOGUE[0], paFcfa: 1500, pvFcfa: 2500, ...over })
  const AVERIFIER = /À confirmer d.abord : cette ancienne réclamation n.a pas été vérifiée\./
  const DEJA = /^Error: Cette réclamation est déjà traitée\.$/

  test('buildDeduitEvent : « à vérifier » → à confirmer d’abord', () => {
    assert.throws(() => buildDeduitEvent({ claim: fnl({ statut: 'a_verifier' }) }, { blReference: 'F-9' }), AVERIFIER)
  })

  test('buildDeduitEvent : réglée, annulée, déduite, mise en stock, statut inconnu → déjà traitée', () => {
    for (const statut of ['reglee', 'annulee', 'deduite', 'mise_en_stock', 'autre', '']) {
      assert.throws(() => buildDeduitEvent({ claim: fnl({ statut }) }, { blReference: 'F-9' }), (e) => DEJA.test(String(e)), `statut « ${statut} »`)
    }
  })

  test('buildDeduitEvent : « ouverte », ou sans champ statut, reste accepté', () => {
    assert.doesNotThrow(() => buildDeduitEvent({ claim: fnl({ statut: 'ouverte' }) }, { blReference: 'F-9' }))
    const sansStatut = fnl()
    delete sansStatut.statut
    assert.doesNotThrow(() => buildDeduitEvent({ claim: sansStatut }, { blReference: 'F-9' }))
    assert.doesNotThrow(() => buildDeduitEvent({ claim: fnl({ statut: null }) }, { blReference: 'F-9' }))
  })

  test('buildMisEnStockEvent : « à vérifier » → à confirmer d’abord', () => {
    assert.throws(() => buildMisEnStockEvent(itemStock({ claim: lnf({ statut: 'a_verifier' }) }), { reference: 'R' }), AVERIFIER)
  })

  test('buildMisEnStockEvent : réglée, annulée, déduite, mise en stock → déjà traitée', () => {
    for (const statut of ['reglee', 'annulee', 'deduite', 'mise_en_stock']) {
      assert.throws(() => buildMisEnStockEvent(itemStock({ claim: lnf({ statut }) }), { reference: 'R' }), (e) => DEJA.test(String(e)), statut)
    }
  })

  test('buildMisEnStockEvent : « ouverte », ou sans champ statut, reste accepté', () => {
    assert.doesNotThrow(() => buildMisEnStockEvent(itemStock(), { reference: 'R' }))
    const sansStatut = lnf()
    delete sansStatut.statut
    assert.doesNotThrow(() => buildMisEnStockEvent(itemStock({ claim: sansStatut }), { reference: 'R' }))
  })

  test('le fichier d’entrée en stock n’accepte pas non plus ce que l’événement refuserait', () => {
    const { products, ignored } = buildStockEntryProducts([
      itemStock({ claim: lnf({ id: 1, statut: 'a_verifier' }) }),
      itemStock({ claim: lnf({ id: 2, statut: 'reglee' }) }),
      itemStock({ claim: lnf({ id: 3 }) }),
    ])
    assert.deepEqual(products.map((p) => p.codeMediciel), ['1001'])
    assert.match(ignored[0].raison, AVERIFIER)
    assert.equal(ignored[1].raison, 'Cette réclamation est déjà traitée.')
  })
})

describe('durcissement 2 : un montant nul n’est jamais « déduit »', () => {
  const fnl = (over = {}) => claim({ id: 7, type: 'facture_non_livre', designation: 'ALEPSAL 50 MG', quantite: 2, prix_eur: 2.145, ...over })
  const NUL = 'Le montant à déduire est nul : rien à déduire.'

  test('prix de la réclamation à 0 → refusé', () => {
    assert.throws(() => buildDeduitEvent({ claim: fnl({ prix_eur: 0 }) }, { blReference: 'F-9' }), { message: NUL })
    assert.throws(() => buildDeduitEvent({ claim: fnl({ prix_eur: '0' }) }, { blReference: 'F-9' }), { message: NUL })
  })

  test('prix saisi à 0 → refusé (même s’il remplace un vrai prix, même sous forme de texte)', () => {
    assert.throws(() => buildDeduitEvent({ claim: fnl({ prix_eur: null }), unitPriceEur: 0 }, { blReference: 'F-9' }), { message: NUL })
    assert.throws(() => buildDeduitEvent({ claim: fnl({ prix_eur: null }), unitPriceEur: '0,00' }, { blReference: 'F-9' }), { message: NUL })
    assert.throws(() => buildDeduitEvent({ claim: fnl(), unitPriceEur: '0' }, { blReference: 'F-9' }), { message: NUL })
  })

  test('un prix saisi > 0 remplace un prix à 0 : accepté', () => {
    const { payload } = buildDeduitEvent({ claim: fnl({ prix_eur: 0 }), unitPriceEur: '3' }, { blReference: 'F-9' })
    assert.equal(payload.montant_eur, 6)
  })

  test('« prix inconnu » reste un message distinct de « montant nul »', () => {
    assert.throws(() => buildDeduitEvent({ claim: fnl({ prix_eur: null }) }, { blReference: 'F-9' }), /prix .* inconnu/)
  })

  test('deductionAmount garde son comportement : 0 avec sa source (l’écran fait la différence)', () => {
    assert.deepEqual(deductionAmount(fnl({ prix_eur: 0 })), { unitPriceEur: 0, montantEur: 0, source: 'facture' })
    assert.deepEqual(deductionAmount(fnl({ prix_eur: null }), '0'), { unitPriceEur: 0, montantEur: 0, source: 'saisi' })
    assert.deepEqual(deductionAmount(fnl({ prix_eur: null })), { unitPriceEur: null, montantEur: null, source: null })
  })
})

describe('durcissement 3 : le fichier refuse les prix que l’événement refuserait', () => {
  const livre = (over = {}) => claim({ id: 31, type: 'livre_non_facture', designation: 'Valium 10MG CPR B/30', quantite: 20, ...over })
  const item = (over = {}) => ({ claim: livre(), product: CATALOGUE[0], paFcfa: 1500, pvFcfa: 2500, ...over })
  const messageEvenement = (it) => {
    try {
      buildMisEnStockEvent(it, { reference: 'RECL261215' })
      return ''
    } catch (e) {
      return e.message
    }
  }

  test('PA ou PV au-dessus de 100 000 000 F → écarté, avec le même message que l’événement', () => {
    const plafond = LIMITES.prix_fcfa
    const cas = [
      [item({ paFcfa: plafond + 1 }), 'Le prix d’achat est trop grand (100 000 000 F au maximum).'],
      [item({ pvFcfa: plafond + 1 }), 'Le prix de vente est trop grand (100 000 000 F au maximum).'],
      [item({ paFcfa: plafond + 1, pvFcfa: plafond + 1 }), 'Le prix d’achat est trop grand (100 000 000 F au maximum). Le prix de vente est trop grand (100 000 000 F au maximum).'],
      [item({ paFcfa: '100 000 001', pvFcfa: '2 500' }), 'Le prix d’achat est trop grand (100 000 000 F au maximum).'],
    ]
    for (const [it, attendu] of cas) {
      const { products, ignored } = buildStockEntryProducts([it])
      assert.deepEqual(products, [])
      assert.equal(ignored[0].raison, attendu)
      assert.equal(messageEvenement(it), attendu, 'même formulation que buildMisEnStockEvent')
    }
  })

  test('pile à la borne : retenu (comme l’événement) ; un prix qui s’arrondit au-delà : écarté', () => {
    const plafond = LIMITES.prix_fcfa
    for (const paFcfa of [plafond, plafond + 0.4]) {
      const it = item({ paFcfa })
      assert.equal(buildStockEntryProducts([it]).products.length, 1, String(paFcfa))
      assert.equal(messageEvenement(it), '')
    }
    const trop = item({ paFcfa: plafond + 0.6 })
    assert.equal(buildStockEntryProducts([trop]).products.length, 0)
    assert.notEqual(messageEvenement(trop), '')
  })

  test('parité : sur une grille d’items, le fichier retient une ligne SI ET SEULEMENT SI l’événement est accepté', () => {
    const plafond = LIMITES.prix_fcfa
    const produits = [CATALOGUE[0], null, { code: '', produit: 'X' }, { produit: 'Y' }]
    const quantites = [undefined, 5, 20, 21, 0, -1, 2.5, 'abc', '3', 200000]
    const prix = [1500, 0, null, 'abc', plafond, plafond + 1]
    const statuts = ['ouverte', 'a_verifier', 'reglee', undefined]
    let retenus = 0
    let refuses = 0
    for (const product of produits) {
      for (const quantite of quantites) {
        for (const paFcfa of prix) {
          for (const pvFcfa of prix) {
            for (const statut of statuts) {
              const c = livre({ statut })
              if (statut === undefined) delete c.statut
              const it = { claim: c, product, paFcfa, pvFcfa }
              if (quantite !== undefined) it.quantite = quantite
              const dansLeFichier = buildStockEntryProducts([it]).products.length === 1
              const evenementOk = messageEvenement(it) === ''
              assert.equal(dansLeFichier, evenementOk, JSON.stringify({ product: product?.code ?? product, quantite, paFcfa, pvFcfa, statut }))
              if (dansLeFichier) retenus += 1
              else refuses += 1
            }
          }
        }
      }
    }
    // La grille contient bien des cas des deux côtés (sinon le test ne prouverait rien).
    assert.ok(retenus > 20 && refuses > 1000, `${retenus} retenus, ${refuses} refusés`)
  })
})

describe('durcissement 4 : quantité d’un item pour la mise en stock', () => {
  const livre = (over = {}) => claim({ id: 31, type: 'livre_non_facture', designation: 'Valium 10MG CPR B/30', quantite: 20, ...over })
  const item = (over = {}) => ({ claim: livre(), product: CATALOGUE[0], paFcfa: 1500, pvFcfa: 2500, ...over })
  const raison = (it) => buildStockEntryProducts([it]).ignored[0]?.raison ?? ''

  test('plus que la réclamation → refusé avec la raison (on ne met pas en stock ce qui n’a pas été livré en trop)', () => {
    assert.equal(raison(item({ quantite: 21 })), 'La quantité dépasse celle de la réclamation (20 au maximum).')
    assert.equal(raison(item({ quantite: '25' })), 'La quantité dépasse celle de la réclamation (20 au maximum).')
    assert.throws(() => buildMisEnStockEvent(item({ quantite: 21 }), { reference: 'R' }), { message: 'La quantité dépasse celle de la réclamation (20 au maximum).' })
  })

  test('autant que la réclamation, ou moins : accepté', () => {
    for (const quantite of [1, 19, 20, '20']) {
      assert.equal(buildStockEntryProducts([item({ quantite })]).products.length, 1, String(quantite))
    }
    assert.equal(buildStockEntryProducts([item({ quantite: 1 })]).products[0].qtyDelivered, 1)
  })

  test('décimale → refusée (le fichier Médiciel compte des unités entières)', () => {
    const attendu = 'La quantité doit être un nombre entier (pas de virgule).'
    for (const quantite of [2.5, '2,5', 0.5, 19.9]) assert.equal(raison(item({ quantite })), attendu, String(quantite))
    // Quantité de la réclamation décimale, aucune quantité propre à l'item.
    assert.equal(raison(item({ claim: livre({ quantite: 1.5 }) })), attendu)
    assert.throws(() => buildMisEnStockEvent(item({ quantite: 2.5 }), { reference: 'R' }), { message: attendu })
  })

  test('nulle, négative, illisible, hors bornes → « pas valide »', () => {
    for (const quantite of [0, -1, -0.5, 'abc', NaN, Infinity, 100001, '0']) {
      assert.equal(raison(item({ quantite })), 'La quantité n’est pas valide.', String(quantite))
    }
  })

  test('quantité de la réclamation illisible mais quantité de l’item valide : pas de plafond connu, accepté', () => {
    assert.equal(buildStockEntryProducts([item({ claim: livre({ quantite: 'x' }), quantite: 3 })]).products[0].qtyDelivered, 3)
  })

  test('une quantité acceptée est toujours un entier positif, jamais au-dessus de la réclamation', () => {
    const quantites = [undefined, 1, 5, 20, 21, 2.5, '7', ' 8 ', '1 0']
    for (const quantite of quantites) {
      const it = item(quantite === undefined ? {} : { quantite })
      for (const p of buildStockEntryProducts([it]).products) {
        assert.ok(Number.isInteger(p.qtyDelivered) && p.qtyDelivered > 0 && p.qtyDelivered <= 20, String(quantite))
        assert.equal(p.qtyOrdered, p.qtyDelivered)
      }
    }
  })
})

describe('durcissement 5 : stockEntryTotals ne compte que ce que le fichier retient', () => {
  const livre = (over = {}) => claim({ type: 'livre_non_facture', quantite: 20, ...over })
  const it = (over = {}) => ({ claim: livre(), product: CATALOGUE[0], paFcfa: 1500, pvFcfa: 2500, ...over })

  test('un jeu mixte : seuls les items valides comptent (unités et valeurs), les autres sont « écartés »', () => {
    const items = [
      it(), // retenu : 20 × 1500 / 2500
      it({ claim: livre({ quantite: 4 }), product: CATALOGUE[1], paFcfa: 3000, pvFcfa: 4500 }), // retenu : 4
      it({ product: null }), // pas de produit (avec prix) : écarté, pas « sans prix »
      it({ product: { code: '', produit: 'X' } }), // produit sans code
      it({ quantite: 0 }), // quantité nulle
      it({ quantite: 2.5 }), // quantité décimale
      it({ quantite: 50 }), // plus que la réclamation
      it({ claim: livre({ type: 'facture_non_livre' }) }), // mauvais type
      it({ paFcfa: LIMITES.prix_fcfa + 1 }), // PA hors borne
      it({ pvFcfa: null }), // sans prix de vente
      it({ paFcfa: 0, pvFcfa: 0 }), // sans aucun prix
      it({ claim: livre({ statut: 'a_verifier' }) }), // pas confirmée
    ]
    const t = stockEntryTotals(items)
    assert.equal(t.lignes, 2)
    assert.equal(t.ignorees, 10)
    assert.equal(t.unites, 24)
    assert.equal(t.valeurAchatFcfa, 20 * 1500 + 4 * 3000)
    assert.equal(t.valeurVenteFcfa, 20 * 2500 + 4 * 4500)
    assert.equal(t.nbSansPrix, 2) // seuls « sans PV » et « PA et PV à 0 » manquent de prix
  })

  test('cohérence : les totaux sont exactement ceux des lignes de buildStockEntryProducts', () => {
    const items = [
      it(),
      it({ quantite: 7, paFcfa: '1 234,5', pvFcfa: 2999 }),
      it({ quantite: 7.5 }),
      it({ product: null }),
      it({ paFcfa: null }),
      null,
      {},
    ]
    const { products, ignored } = buildStockEntryProducts(items)
    const t = stockEntryTotals(items)
    assert.equal(t.lignes, products.length)
    assert.equal(t.ignorees, ignored.length)
    assert.equal(t.lignes + t.ignorees, items.length)
    assert.equal(t.unites, products.reduce((s, p) => s + p.qtyDelivered, 0))
    assert.equal(t.valeurAchatFcfa, products.reduce((s, p) => s + p.qtyDelivered * p.paCfa, 0))
    assert.equal(t.valeurVenteFcfa, products.reduce((s, p) => s + p.qtyDelivered * p.pvPublic, 0))
  })

  test('nbSansPrix = items écartés auxquels il manque un prix (les autres écartés n’y comptent pas)', () => {
    const t = stockEntryTotals([
      it({ paFcfa: null }),
      it({ pvFcfa: '' }),
      it({ paFcfa: null, pvFcfa: null }),
      it({ product: null }), // écarté, mais il a ses deux prix
      it({ quantite: 'abc' }), // écarté, mais il a ses deux prix
    ])
    assert.equal(t.ignorees, 5)
    assert.equal(t.nbSansPrix, 3)
    assert.equal(t.lignes, 0)
  })

  test('les champs lignes et ignorees existent toujours (liste vide comprise)', () => {
    assert.deepEqual(stockEntryTotals([]), { lignes: 0, ignorees: 0, unites: 0, valeurAchatFcfa: 0, valeurVenteFcfa: 0, nbSansPrix: 0 })
    assert.deepEqual(Object.keys(stockEntryTotals([it()])).sort(), ['ignorees', 'lignes', 'nbSansPrix', 'unites', 'valeurAchatFcfa', 'valeurVenteFcfa'])
  })
})

describe('durcissement 6 : summarize et alertsSummary n’ont pas le même « aRelancer »', () => {
  // Un jeu où les deux sens divergent : 40 j (à relancer), 70 j (à trancher),
  // 45 j déjà relancée depuis le 30e jour, 45 j « à vérifier ».
  const jeu = () => [
    claim({ designation: 'recente', date_constat: iso(5) }),
    claim({ designation: 'a relancer 40 j', date_constat: iso(40) }),
    claim({ designation: 'a trancher 70 j', date_constat: iso(70) }),
    claim({ designation: 'relancee depuis le 30e jour', date_constat: iso(45), derniere_relance: iso(10), nb_relances: 1 }),
    claim({ designation: 'a verifier 45 j', date_constat: iso(45), statut: 'a_verifier', origine: 'reprise' }),
  ]

  test('summarize.aRelancer = relancer + trancher (anciennes à vérifier comprises, relancées comprises)', () => {
    const s = summarize(jeu(), TODAY)
    assert.equal(s.aRelancer, 4) // 40 j + 70 j + 45 j (relancée) + 45 j (à vérifier)
    assert.equal(s.aTrancher, 1)
  })

  test('alertsSummary.aRelancer = « à relancer » seulement (ni trancher, ni déjà relancées, ni à vérifier)', () => {
    const s = alertsSummary(jeu(), TODAY)
    assert.equal(s.aRelancer, 1) // le 40 j
    assert.equal(s.aTrancher, 1)
    assert.equal(s.aVerifier, 1)
    assert.equal(s.total, 3)
  })

  test('même liste, deux chiffres différents : à ne pas confondre', () => {
    const liste = jeu()
    assert.notEqual(summarize(liste, TODAY).aRelancer, alertsSummary(liste, TODAY).aRelancer)
    // Ils ne coïncident que si rien n'a dépassé 60 jours, rien n'est relancé et rien n'est à vérifier.
    const simple = [claim({ date_constat: iso(31) }), claim({ date_constat: iso(5) })]
    assert.equal(summarize(simple, TODAY).aRelancer, alertsSummary(simple, TODAY).aRelancer)
  })
})

describe('durcissement 7 : matchCatalogue signale un code différent (codeDiffere)', () => {
  const reclam = (over = {}) => claim({ type: 'livre_non_facture', code_mediciel: null, ...over })

  test('trouvé par libellé, mais le produit a un AUTRE code que la réclamation → true', () => {
    const r = matchCatalogue(reclam({ code_mediciel: '9999', designation: 'ALEPSAL 15 MG CPR B/30' }), CATALOGUE)
    assert.equal(r.by, 'libelle')
    assert.equal(r.product, CATALOGUE[3])
    assert.equal(r.codeDiffere, true)
  })

  test('le code est comparé sans les espaces', () => {
    const r = matchCatalogue(reclam({ code_mediciel: ' 9999 ', designation: 'Valium 10MG CPR B/30' }), CATALOGUE)
    assert.equal(r.codeDiffere, true)
    assert.equal(r.product.code, '1001')
  })

  test('trouvé par code → false', () => {
    const r = matchCatalogue(reclam({ code_mediciel: ' 1003 ', designation: 'TOUT AUTRE NOM' }), CATALOGUE)
    assert.equal(r.by, 'code')
    assert.equal(r.codeDiffere, false)
    // Même quand le libellé désigne un autre produit : le code décide, rien à signaler.
    assert.equal(matchCatalogue(reclam({ code_mediciel: '1001', designation: 'VALIUM 10MG/2ML INJ B/6' }), CATALOGUE).codeDiffere, false)
  })

  test('la réclamation n’a pas de code (vide, absent, espaces) → false', () => {
    for (const code_mediciel of [null, undefined, '', '   ']) {
      const r = matchCatalogue(reclam({ code_mediciel, designation: 'Valium 10MG CPR B/30' }), CATALOGUE)
      assert.equal(r.by, 'libelle')
      assert.equal(r.codeDiffere, false, String(code_mediciel))
    }
  })

  test('le produit trouvé n’a pas de code → false (il n’a pas d’« autre » code)', () => {
    const r = matchCatalogue(reclam({ code_mediciel: '5', designation: 'X 1' }), [{ code: '', produit: 'X 1' }])
    assert.equal(r.by, 'libelle')
    assert.equal(r.codeDiffere, false)
  })

  test('rien trouvé, ou ambigu → false, et by / product inchangés', () => {
    assert.deepEqual(matchCatalogue(reclam({ code_mediciel: '9999', designation: 'INCONNU' }), CATALOGUE), { product: null, by: null, codeDiffere: false })
    const doublons = [{ code: '1', produit: 'EFFERALGAN 500 B/16' }, { code: '2', produit: 'Efferalgan 500 B/16' }]
    assert.deepEqual(matchCatalogue(reclam({ code_mediciel: '9', designation: 'EFFERALGAN 500 B/16' }), doublons), { product: null, by: null, codeDiffere: false })
  })

  test('plusieurs lignes du même code : le code est comparé au code commun', () => {
    const cat = [{ code: '77', produit: 'DOLIPRANE 1000 CPR B/8' }, { code: '77', produit: 'DOLIPRANE 1000 CPR B/8' }]
    assert.equal(matchCatalogue(reclam({ code_mediciel: '88', designation: 'doliprane 1000 cpr b/8' }), cat).codeDiffere, true)
    assert.equal(matchCatalogue(reclam({ code_mediciel: '77', designation: 'doliprane 1000 cpr b/8' }), cat).codeDiffere, false)
  })
})

describe('durcissement 8 : le prix de la note de déduction garde ses décimales', () => {
  const fnl = (over = {}) => claim({ id: 7, type: 'facture_non_livre', designation: 'ALEPSAL 50 MG', quantite: 3, prix_eur: null, ...over })

  test('jusqu’à 6 décimales, sans zéros de fin, cohérent avec montant_eur', () => {
    const { payload } = buildDeduitEvent({ claim: fnl(), unitPriceEur: '2,123456' }, { blReference: 'F-9' })
    assert.equal(payload.montant_eur, 6.370368)
    assert.equal(payload.note, 'Déduit au règlement de la facture N° F-9 : 3 × ALEPSAL 50 MG à 2,123456 € = 6,370368 € HT (prix saisi)')
  })

  test('le prix affiché × la quantité redonne le montant enregistré', () => {
    for (const saisi of ['2,123456', '0,000123', '1,5', '12,34567', '7']) {
      const { payload } = buildDeduitEvent({ claim: fnl({ quantite: 4 }), unitPriceEur: saisi }, { blReference: 'F-9' })
      const [, prixAffiche, montantAffiche] = /à ([\d,]+) € = ([\d,]+) € HT/.exec(payload.note)
      const prix = Number(prixAffiche.replace(',', '.'))
      assert.ok(Math.abs(prix * 4 - payload.montant_eur) < 5e-6, `${saisi} : ${prix} × 4 ≠ ${payload.montant_eur}`)
      assert.equal(Number(montantAffiche.replace(',', '.')), payload.montant_eur)
    }
  })

  test('zéros de fin retirés, mais toujours au moins 2 décimales ; au-delà de 6 décimales : arrondi', () => {
    const note = (saisi) => buildDeduitEvent({ claim: fnl({ quantite: 1 }), unitPriceEur: saisi }, { blReference: 'F-9' }).payload.note
    assert.match(note('2,500000'), / à 2,50 € = 2,50 € HT/)
    assert.match(note('0,1'), / à 0,10 € = 0,10 € HT/)
    assert.match(note('3'), / à 3,00 € = 3,00 € HT/)
    assert.match(note('2,1200'), / à 2,12 € = 2,12 € HT/)
    assert.match(note('1,23456789'), / à 1,234568 € = 1,234568 € HT/)
    assert.match(note('0,000001'), / à 0,000001 € = 0,000001 € HT/)
  })

  test('prix de la facture à 4 décimales (la base en garde 4) : affiché en entier', () => {
    const { payload } = buildDeduitEvent({ claim: fnl({ prix_eur: 2.1235, quantite: 2 }) }, { blReference: 'F-9' })
    assert.match(payload.note, / à 2,1235 € = 4,247 € HT \(prix de la facture\)/)
  })
})

describe('corrections : une décision n’est jamais écrite sur une réclamation déjà traitée (relecture avant écriture)', () => {
  const fnl = (over = {}) => claim({ type: 'facture_non_livre', ...over })

  test('« deduit » / « mis_en_stock » : seulement sur une réclamation encore « ouverte »', () => {
    for (const kind of ['deduit', 'mis_en_stock']) {
      assert.equal(decisionBlockedReason(fnl({ statut: 'ouverte' }), kind), '')
      assert.match(decisionBlockedReason(fnl({ statut: 'deduite' }), kind), /Déjà traitée par un collègue \(Déduite\) : rien n’a été écrit/)
      assert.match(decisionBlockedReason(fnl({ statut: 'reglee' }), kind), /\(Réglée\)/)
      assert.match(decisionBlockedReason(fnl({ statut: 'mise_en_stock' }), kind), /\(Mise en stock\)/)
      assert.match(decisionBlockedReason(fnl({ statut: 'annulee' }), kind), /\(Annulée\)/)
      assert.match(decisionBlockedReason(fnl({ statut: 'a_verifier' }), kind), /À confirmer d’abord/)
    }
  })

  test('« regle » : encore active suffit (ouverte ou à vérifier) ; plus rien dès qu’elle est terminée', () => {
    assert.equal(decisionBlockedReason(fnl({ statut: 'ouverte' }), 'regle'), '')
    assert.equal(decisionBlockedReason(fnl({ statut: 'a_verifier' }), 'regle'), '')
    // Le cas du constat : une déduction faite par un collègue ne doit pas être masquée par un « regle ».
    assert.match(decisionBlockedReason(fnl({ statut: 'deduite' }), 'regle'), /Déjà traitée par un collègue \(Déduite\)/)
    assert.match(decisionBlockedReason(fnl({ statut: 'reglee' }), 'regle'), /\(Réglée\)/)
    assert.match(decisionBlockedReason(fnl({ statut: 'annulee' }), 'regle'), /\(Annulée\)/)
  })

  test('réclamation absente de la liste relue, ou statut inconnu : refus clair, jamais d’exception', () => {
    assert.match(decisionBlockedReason(undefined, 'deduit'), /n’existe plus/)
    assert.match(decisionBlockedReason(null, 'regle'), /n’existe plus/)
    assert.match(decisionBlockedReason({ id: 1, statut: 'bizarre' }, 'deduit'), /Déjà traitée par un collègue \(bizarre\)/)
    assert.match(decisionBlockedReason({ id: 1 }, 'regle'), /Déjà traitée/)
  })
})

describe('corrections : ne plus reproposer ce qui vient d’être traité (excludeHandledClaims)', () => {
  const liste = [claim({ id: 901 }), claim({ id: 902 }), claim({ id: 903 })]

  test('retire les ids donnés (objet, tableau ou Set ; ids numériques ou texte)', () => {
    assert.deepEqual(excludeHandledClaims(liste, { 901: true, 903: true }).map((c) => c.id), [902])
    assert.deepEqual(excludeHandledClaims(liste, [902]).map((c) => c.id), [901, 903])
    assert.deepEqual(excludeHandledClaims(liste, new Set(['901', 902])).map((c) => c.id), [903])
  })

  test('un objet { id: false } ne retire rien ; rien à retirer = la liste telle quelle', () => {
    assert.equal(excludeHandledClaims(liste, { 901: false }).length, 3)
    assert.equal(excludeHandledClaims(liste, {}).length, 3)
    assert.equal(excludeHandledClaims(liste, undefined).length, 3)
    assert.equal(excludeHandledClaims(liste, null).length, 3)
  })

  test('liste absente ou avec des trous : pas d’exception ; ne modifie pas la liste reçue', () => {
    assert.deepEqual(excludeHandledClaims(undefined, [1]), [])
    assert.deepEqual(excludeHandledClaims([null, claim({ id: 910 })], []).map((c) => c.id), [910])
    const avant = liste.map((c) => c.id)
    excludeHandledClaims(liste, [901])
    assert.deepEqual(liste.map((c) => c.id), avant)
  })

  test('scénario du constat : 3 mises en stock enregistrées, relecture échouée : plus reproposées', () => {
    const aMettreEnStock = claimsToStock(
      [1, 2, 3, 4].map((i) => claim({ id: 920 + i, type: 'livre_non_facture', date_constat: iso(70) })),
      'Champeaux',
      TODAY,
    )
    assert.equal(aMettreEnStock.length, 4)
    // La liste n'a pas été relue : les statuts affichés sont encore « ouverte »…
    const restant = excludeHandledClaims(aMettreEnStock, { 921: true, 922: true, 923: true })
    // …mais les 3 lignes enregistrées ne sont plus proposées.
    assert.deepEqual(restant.map((c) => c.id), [924])
  })
})

describe('corrections : la base est-elle à l’étape 3 ? (etape3Presente)', () => {
  const avant = { id: 1, statut: 'ouverte', date_constat: '2026-01-01' }
  const apres = { ...avant, montant_deduit_eur: null, date_mise_en_stock: null, ref_mise_en_stock: null }

  test('colonnes de l’étape 3 présentes (même à null) : true', () => {
    assert.equal(etape3Presente([apres]), true)
    assert.equal(etape3Presente([apres, avant]), true)
  })

  test('colonnes absentes de la vue : false', () => {
    assert.equal(etape3Presente([avant]), false)
    assert.equal(etape3Presente([{ ...avant, montant_deduit_eur: null }]), false)
    assert.equal(etape3Presente([{ ...avant, date_mise_en_stock: null }]), false)
  })

  test('aucune ligne lue (ou liste illisible) : on ne sait pas, donc on ne bloque rien (null)', () => {
    assert.equal(etape3Presente([]), null)
    assert.equal(etape3Presente(null), null)
    assert.equal(etape3Presente(undefined), null)
    assert.equal(etape3Presente([null, undefined]), null)
  })
})

describe('corrections : la phrase de confirmation en bloc nomme les fournisseurs', () => {
  const ligne = (id, supplier_name) => claim({ id, supplier_name, statut: 'a_verifier' })

  test('un seul fournisseur : son nom, et « cette ligne » au singulier', () => {
    assert.equal(bulkConfirmationSentence([ligne(1, 'Toko'), ligne(2, 'Toko')]), 'Vous confirmez que « Toko » n’a rien régularisé pour ces 2 lignes.')
    assert.equal(bulkConfirmationSentence([ligne(3, 'Toko')]), 'Vous confirmez que « Toko » n’a rien régularisé pour cette ligne.')
  })

  test('« Tous les fournisseurs » : chaque fournisseur avec son nombre de lignes, au pluriel', () => {
    const texte = bulkConfirmationSentence([
      ...Array.from({ length: 7 }, (_, i) => ligne(10 + i, 'La Poste')),
      ...Array.from({ length: 6 }, (_, i) => ligne(30 + i, 'Toko')),
      ligne(50, 'Champeaux'),
      ligne(51, 'Champeaux'),
    ])
    assert.match(texte, /^Vous confirmez que ces 3 fournisseurs n’ont rien régularisé \(/)
    assert.match(texte, /La Poste 7/)
    assert.match(texte, /Toko 6/)
    assert.match(texte, /Champeaux 2/)
    assert.match(texte, /15 lignes en tout\.$/)
    assert.ok(!/le fournisseur n’a rien/.test(texte))
  })

  test('liste vide ou nom illisible : phrase générique, pas d’exception', () => {
    assert.equal(bulkConfirmationSentence([]), 'Vous confirmez que le fournisseur n’a rien régularisé pour cette ligne.')
    assert.equal(bulkConfirmationSentence(undefined), 'Vous confirmez que le fournisseur n’a rien régularisé pour cette ligne.')
    assert.match(bulkConfirmationSentence([ligne(60, '   ')]), /le fournisseur n’a rien régularisé pour cette ligne/)
  })
})

describe('corrections : la liste Excel des déductions ne reprend que les lignes déductibles', () => {
  const ligne = (id, over = {}) => ({ s: { claim: claim({ id }) }, info: { item: { claim: claim({ id }) } }, eligible: true, ...over })
  const rows = [
    ligne(1),
    ligne(2, { eligible: false, recuCochee: true }), // cochée « Reçu » : ne se déduit pas
    ligne(3),
    ligne(4, { eligible: false }), // prix inconnu ou facture non lue
  ]
  const ids = (r) => r.rows.map((x) => x.s.claim.id)

  test('rien de coché : toutes les lignes déductibles, JAMAIS celles cochées « Reçu » ni non déductibles', () => {
    const r = deductionListRows(rows, () => false)
    assert.deepEqual(ids(r), [1, 3])
    assert.equal(r.coches, false)
  })

  test('des lignes cochées : seulement celles-là', () => {
    const r = deductionListRows(rows, (x) => x.s.claim.id === 3)
    assert.deepEqual(ids(r), [3])
    assert.equal(r.coches, true)
  })

  test('une case cochée sur une ligne non déductible ne compte pas (la liste retombe sur les déductibles)', () => {
    const r = deductionListRows(rows, (x) => x.s.claim.id === 2)
    assert.deepEqual(ids(r), [1, 3])
    assert.equal(r.coches, false)
  })

  test('rien de déductible (facture non lue, tout « Reçu »…) : liste vide, le bouton se désactive', () => {
    assert.deepEqual(deductionListRows(rows.map((x) => ({ ...x, eligible: false })), () => true), { rows: [], coches: false })
    assert.deepEqual(deductionListRows(undefined, () => true), { rows: [], coches: false })
  })

  test('le total du fichier = celui des seules lignes déductibles (cas du constat : CLAMOXYL « Reçu » à 9,99 €)', async () => {
    const clamoxyl = claim({ id: 70, designation: 'CLAMOXYL', quantite: 1, prix_eur: 9.99 })
    const alepsal = claim({ id: 71, designation: 'ALEPSAL 50 MG', quantite: 2, prix_eur: 2.145 })
    const lignes = [
      { s: { claim: clamoxyl }, info: { item: { claim: clamoxyl } }, eligible: false, recuCochee: true },
      { s: { claim: alepsal }, info: { item: { claim: alepsal } }, eligible: true },
    ]
    const { rows: gardees } = deductionListRows(lignes, () => false)
    const { lignes: xlsx } = await lireXlsx(generateDeductionXlsxBlob(gardees.map((r) => r.info.item), { supplier: 'Champeaux', today: TODAY }))
    const texte = JSON.stringify(xlsx)
    assert.ok(!texte.includes('CLAMOXYL'))
    assert.deepEqual(xlsx[xlsx.length - 1], ['TOTAL', '', '', '', '', 4.29])
  })

  test('le fichier dit « proposition, rien d’enregistré » quand on le lui demande, et seulement alors', async () => {
    const items = [{ claim: claim({ id: 80, designation: 'ALEPSAL', quantite: 1, prix_eur: 1 }) }]
    const avec = await lireXlsx(generateDeductionXlsxBlob(items, { today: TODAY, proposition: true }))
    const sans = await lireXlsx(generateDeductionXlsxBlob(items, { today: TODAY }))
    assert.ok(avec.lignes.some((l) => l[0] === 'Statut' && /Proposition, rien d’enregistré/.test(l[1])))
    assert.ok(!sans.lignes.some((l) => l[0] === 'Statut'))
  })
})

describe('corrections : la référence d’un fichier d’entrée en stock porte l’heure (deux postes, même jour)', () => {
  test('hhmm en heure locale, puis la lettre du compteur (B, C…) pour le 2e fichier du jour', () => {
    assert.equal(stockEntryFileSuffix(new Date(2026, 11, 15, 14, 32), 0), '1432')
    assert.equal(stockEntryFileSuffix(new Date(2026, 11, 15, 9, 5), 1), '0905B')
    assert.equal(stockEntryFileSuffix(new Date(2026, 11, 15, 0, 0), 2), '0000C')
    assert.equal(stockEntryFileSuffix(new Date(2026, 11, 15, 23, 59), 25), '2359Z')
    assert.equal(stockEntryFileSuffix(new Date(2026, 11, 15, 12, 0), 26), '120027')
  })

  test('deux postes le même jour à des heures différentes : deux références différentes', () => {
    const poste1 = stockEntryReference(new Date(2026, 11, 15, 9, 10), stockEntryFileSuffix(new Date(2026, 11, 15, 9, 10), 0))
    const poste2 = stockEntryReference(new Date(2026, 11, 15, 15, 40), stockEntryFileSuffix(new Date(2026, 11, 15, 15, 40), 0))
    assert.equal(poste1, 'RECL2612150910')
    assert.equal(poste2, 'RECL2612151540')
    assert.notEqual(poste1, poste2)
  })

  test('jamais plus de 20 caractères, même avec un grand compteur ; que des lettres et des chiffres', () => {
    const ref = stockEntryReference(new Date(2026, 11, 15, 12, 0), stockEntryFileSuffix(new Date(2026, 11, 15, 12, 0), 9999))
    assert.ok(ref.length <= 20)
    assert.match(ref, /^[A-Z0-9]+$/)
    assert.match(stockEntryReference(new Date(2026, 11, 15, 12, 0), stockEntryFileSuffix(new Date(2026, 11, 15, 12, 0), 3)), /^RECL2612151200D$/)
  })

  test('date absente ou illisible : pas d’exception, 4 chiffres d’heure', () => {
    assert.match(stockEntryFileSuffix(), /^\d{4}$/)
    assert.match(stockEntryFileSuffix(new Date('x'), 1), /^\d{4}B$/)
    assert.match(stockEntryFileSuffix(null, 0), /^\d{4}$/)
  })
})
