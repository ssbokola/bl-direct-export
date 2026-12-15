// Tests de reclamationsApi.js avec un FAUX client Supabase : aucun réseau,
// aucune écriture en base. `node --test src/utils/reclamationsApi.test.js`
//
// reclamationsApi.js importe supabaseClient.js, qui lit `import.meta.env`
// (Vite) et ne peut pas tourner sous Node. On le remplace donc, le temps du
// test, par un module factice (hook de résolution) ; l'import avec
// `?mode=null` obtient la variante « Supabase non configuré ».
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register(
  'data:text/javascript,' +
    encodeURIComponent(`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier.endsWith('/supabaseClient.js')) {
          const nul = String(context.parentURL || '').includes('mode=null')
          const source = nul
            ? 'export const supabase = null'
            : 'export const supabase = { from: (...a) => globalThis.__fakeDb.from(...a) }'
          return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
        }
        return nextResolve(specifier, context)
      }
    `),
)

let api
let apiNonConfigure

before(async () => {
  api = await import('./reclamationsApi.js')
  apiNonConfigure = await import('./reclamationsApi.js?mode=null')
})

after(() => {
  delete globalThis.__fakeDb
})

/**
 * Faux `supabase.from(table)` : un constructeur de requête qui enregistre
 * chaque appel chaîné (`insert`, `select`, `range`…) et, quand on l'attend
 * (`await`), répond ce que renvoie `repondre(requete)`.
 */
function fauxClient(repondre) {
  const requetes = []
  const from = (table) => {
    const requete = { table, ops: [] }
    const constructeur = new Proxy(function () {}, {
      get(_, prop) {
        if (prop === 'then') {
          return (ok, ko) => Promise.resolve().then(() => repondre(requete, requetes.length)).then(ok, ko)
        }
        return (...args) => {
          requete.ops.push({ op: prop, args })
          return constructeur
        }
      },
    })
    requetes.push(requete)
    return constructeur
  }
  globalThis.__fakeDb = { from }
  return requetes
}

const op = (requete, nom) => requete.ops.find((o) => o.op === nom)
const ops = (requete, nom) => requete.ops.filter((o) => o.op === nom)
const nomsOps = (requetes) => requetes.flatMap((r) => r.ops.map((o) => o.op))

describe('Supabase non configuré', () => {
  test('chaque fonction lève un message lisible', async () => {
    const valide = { supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: 1, type: 'facture_non_livre' }
    const appels = [
      () => apiNonConfigure.fetchReclamations(),
      () => apiNonConfigure.createReclamation(valide),
      () => apiNonConfigure.createConfusion({ facture: { designation: 'A', quantite: 1 }, livre: { designation: 'B', quantite: 1 }, common: { supplier_name: 'S', bl_reference: 'F1' } }),
      () => apiNonConfigure.addEvent([1], { event: 'relance' }),
      () => apiNonConfigure.fetchRecentBls(),
      () => apiNonConfigure.fetchBlLines('F1', 'S'),
      () => apiNonConfigure.searchProducts('dolip'),
      () => apiNonConfigure.fetchSupplierNames(),
      () => apiNonConfigure.fetchLatestPrices(['3002229']),
    ]
    for (const appel of appels) {
      await assert.rejects(appel, (err) => err instanceof Error && /pas configurée/.test(err.message))
    }
  })

  test('cas qui ne demandent aucune requête : réponse vide, pas d’erreur', async () => {
    assert.deepEqual(await apiNonConfigure.searchProducts('d'), [])
    assert.deepEqual(await apiNonConfigure.fetchBlLines('', 'S'), [])
    assert.deepEqual(await apiNonConfigure.fetchLatestPrices([]), {})
  })
})

describe('createReclamation', () => {
  test('saisie invalide : message en français, aucune requête', async () => {
    const requetes = fauxClient(() => ({ data: null, error: null }))
    await assert.rejects(
      api.createReclamation({ supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: 0, type: 'facture_non_livre' }),
      /supérieure à zéro/,
    )
    await assert.rejects(api.createReclamation({ supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: 1 }), /type/)
    assert.equal(requetes.length, 0)
  })

  test('insère UNE ligne dans reclamations et renvoie la ligne insérée', async () => {
    const inseree = { id: 12, supplier_name: 'Champeaux' }
    const requetes = fauxClient(() => ({ data: inseree, error: null }))
    const res = await api.createReclamation({
      supplier_name: ' Champeaux ',
      bl_reference: 'F-1',
      type: 'livre_non_facture',
      designation: 'EFFERALGAN',
      quantite: '2',
      prix_eur: '',
      saisi_par: 'Awa',
    })
    assert.equal(res, inseree)
    assert.equal(requetes.length, 1)
    assert.equal(requetes[0].table, 'reclamations')
    const ligne = op(requetes[0], 'insert').args[0]
    assert.ok(!Array.isArray(ligne))
    assert.equal(ligne.supplier_name, 'Champeaux')
    assert.equal(ligne.quantite, 2)
    assert.equal(ligne.prix_eur, null)
    assert.ok(!('date_constat' in ligne), 'la date par défaut de la base s’applique')
  })

  test('erreur de la base : message lisible', async () => {
    fauxClient(() => ({ data: null, error: { message: 'new row violates check constraint', code: '23514' } }))
    await assert.rejects(
      api.createReclamation({ supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: 1, type: 'facture_non_livre' }),
      (err) => /refusée par la base/.test(err.message) && err.cause?.code === '23514',
    )
  })

  test('réseau coupé : message lisible', async () => {
    fauxClient(() => {
      throw new TypeError('Failed to fetch')
    })
    await assert.rejects(
      api.createReclamation({ supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: 1, type: 'facture_non_livre' }),
      /ne répond pas/,
    )
  })
})

describe('createConfusion', () => {
  const entree = () => ({
    facture: { designation: 'AMOXICILLINE 500', quantite: 2, prix_eur: 3 },
    livre: { designation: 'AMOXICILLINE 1G', quantite: 2 },
    common: { supplier_name: 'Champeaux', bl_reference: 'F-9', saisi_par: 'Awa' },
  })

  test('UN SEUL appel insert avec les deux lignes, même groupe_confusion', async () => {
    const requetes = fauxClient((requete) => {
      const lignes = op(requete, 'insert').args[0].map((l, i) => ({ id: 100 + i, ...l }))
      return { data: [...lignes].reverse(), error: null } // ordre inversé exprès
    })
    const [facturee, recue] = await api.createConfusion(entree())
    assert.equal(requetes.length, 1)
    assert.equal(ops(requetes[0], 'insert').length, 1)
    const lignes = op(requetes[0], 'insert').args[0]
    assert.equal(lignes.length, 2)
    assert.equal(lignes[0].groupe_confusion, lignes[1].groupe_confusion)
    assert.match(lignes[0].groupe_confusion, /^[0-9a-f-]{36}$/)
    assert.equal(facturee.type, 'facture_non_livre')
    assert.equal(recue.type, 'livre_non_facture')
    assert.equal(facturee.designation, 'AMOXICILLINE 500')
    assert.equal(recue.designation, 'AMOXICILLINE 1G')
  })

  test('deux confusions successives : deux groupes différents', async () => {
    const requetes = fauxClient((requete) => ({ data: op(requete, 'insert').args[0], error: null }))
    await api.createConfusion(entree())
    await api.createConfusion(entree())
    const g1 = op(requetes[0], 'insert').args[0][0].groupe_confusion
    const g2 = op(requetes[1], 'insert').args[0][0].groupe_confusion
    assert.notEqual(g1, g2)
  })

  test('une moitié invalide : rien n’est envoyé, message qui dit laquelle', async () => {
    const requetes = fauxClient(() => ({ data: [], error: null }))
    const e = entree()
    e.livre.quantite = -1
    await assert.rejects(api.createConfusion(e), /Produit reçu à la place : La quantité doit être supérieure à zéro/)
    assert.equal(requetes.length, 0)
  })
})

describe('addEvent', () => {
  test('un seul insert, un événement par réclamation', async () => {
    const requetes = fauxClient((requete) => ({ data: op(requete, 'insert').args[0], error: null }))
    const res = await api.addEvent([4, 5, 6], { event: 'relance', saisi_par: 'Awa', note: 'WhatsApp du 15/12' })
    assert.equal(requetes.length, 1)
    assert.equal(requetes[0].table, 'reclamation_events')
    const lignes = op(requetes[0], 'insert').args[0]
    assert.deepEqual(lignes.map((l) => l.reclamation_id), [4, 5, 6])
    assert.ok(lignes.every((l) => l.event === 'relance' && l.saisi_par === 'Awa' && l.note === 'WhatsApp du 15/12'))
    assert.equal(res.length, 3)
  })

  test('accepte un id seul ; « regle » garde la facture de régularisation', async () => {
    const requetes = fauxClient((requete) => ({ data: op(requete, 'insert').args[0], error: null }))
    await api.addEvent(9, { event: 'regle', bl_reference: 'F-77' })
    const lignes = op(requetes[0], 'insert').args[0]
    assert.deepEqual(lignes, [{ reclamation_id: 9, event: 'regle', bl_reference: 'F-77', quantite: null, note: null, saisi_par: null }])
  })

  test('« deduit » : le montant part dans le même insert, avec la facture sur laquelle on déduit', async () => {
    const requetes = fauxClient((requete) => ({ data: op(requete, 'insert').args[0], error: null }))
    await api.addEvent([12], {
      event: 'deduit',
      bl_reference: '260018000',
      quantite: 2,
      montant_eur: 4.29,
      note: 'Déduit au règlement de la facture N° 260018000',
      saisi_par: 'Awa',
    })
    assert.equal(requetes.length, 1)
    assert.equal(requetes[0].table, 'reclamation_events')
    assert.equal(ops(requetes[0], 'insert').length, 1)
    assert.deepEqual(op(requetes[0], 'insert').args[0], [
      {
        reclamation_id: 12,
        event: 'deduit',
        bl_reference: '260018000',
        quantite: 2,
        note: 'Déduit au règlement de la facture N° 260018000',
        saisi_par: 'Awa',
        montant_eur: 4.29,
      },
    ])
  })

  test('« mis_en_stock » : la référence du fichier et les deux prix partent dans le même insert', async () => {
    const requetes = fauxClient((requete) => ({ data: op(requete, 'insert').args[0], error: null }))
    await api.addEvent([3, 4], { event: 'mis_en_stock', bl_reference: 'RECL261215', quantite: 20, prix_achat_fcfa: 1500, prix_vente_fcfa: '2 500' })
    assert.equal(requetes.length, 1)
    const lignes = op(requetes[0], 'insert').args[0]
    assert.deepEqual(lignes.map((l) => l.reclamation_id), [3, 4])
    assert.ok(lignes.every((l) => l.event === 'mis_en_stock' && l.bl_reference === 'RECL261215' && l.prix_achat_fcfa === 1500 && l.prix_vente_fcfa === 2500))
  })

  test('champs qui ne vont pas avec l’événement, ou manquants : refusés sans requête', async () => {
    const requetes = fauxClient(() => ({ data: [], error: null }))
    await assert.rejects(api.addEvent([1], { event: 'relance', montant_eur: 5 }), /qu’avec une déduction/)
    await assert.rejects(api.addEvent([1], { event: 'regle', bl_reference: 'F', prix_achat_fcfa: 5 }), /qu’avec une mise en stock/)
    await assert.rejects(api.addEvent([1], { event: 'deduit', bl_reference: 'F' }), /Indiquez le montant/)
    await assert.rejects(api.addEvent([1], { event: 'deduit', montant_eur: 5 }), /numéro de la facture/)
    await assert.rejects(api.addEvent([1], { event: 'deduit', bl_reference: 'F', montant_eur: -3 }), /n’est pas valide/)
    await assert.rejects(api.addEvent([1], { event: 'deduit', bl_reference: 'F', montant_eur: 100000001 }), /trop grand/)
    await assert.rejects(api.addEvent([1], { event: 'mis_en_stock' }), /référence du fichier/)
    await assert.rejects(api.addEvent([1], { event: 'mis_en_stock', bl_reference: 'R', prix_vente_fcfa: 'abc' }), /n’est pas valide/)
    assert.equal(requetes.length, 0)
  })

  test('sans second argument ou avec null : message clair, aucune requête', async () => {
    const requetes = fauxClient(() => ({ data: [], error: null }))
    await assert.rejects(api.addEvent([1]), /pas reconnu/)
    await assert.rejects(api.addEvent([1], null), /pas reconnu/)
    assert.equal(requetes.length, 0)
  })

  test('erreur de la base sur un événement « deduit » : message lisible', async () => {
    fauxClient(() => ({ data: null, error: { message: 'violates check constraint "reclamation_events_event_valide"', code: '23514' } }))
    await assert.rejects(
      api.addEvent([1], { event: 'deduit', bl_reference: 'F', montant_eur: 5 }),
      (err) => /Impossible d’enregistrer cette action/.test(err.message) && /refusée par la base/.test(err.message),
    )
  })

  test('événement hors liste ou id absurde : refusé sans requête', async () => {
    const requetes = fauxClient(() => ({ data: [], error: null }))
    await assert.rejects(api.addEvent([1], { event: 'supprime' }), /pas reconnu/)
    await assert.rejects(api.addEvent([], { event: 'relance' }), /Aucune réclamation/)
    await assert.rejects(api.addEvent(['x'], { event: 'relance' }), /pas valide/)
    assert.equal(requetes.length, 0)
  })
})

describe('fetchReclamations', () => {
  test('pagination par 1000, tri stable (date puis id), doublons d’id écartés', async () => {
    const page = (debut, n) => Array.from({ length: n }, (_, i) => ({ id: debut - i, date_constat: '2026-12-01' }))
    const requetes = fauxClient((requete) => {
      const [de] = op(requete, 'range').args
      if (de === 0) return { data: page(2500, 1000), error: null }
      if (de === 1000) return { data: [{ id: 1501, date_constat: '2026-12-01' }, ...page(1499, 999)], error: null } // 1501 déjà vu à la page 1
      return { data: page(500, 500), error: null }
    })
    const res = await api.fetchReclamations()
    assert.deepEqual(requetes.map((r) => op(r, 'range').args), [[0, 999], [1000, 1999], [2000, 2999]])
    assert.ok(requetes.every((r) => r.table === 'reclamations_suivi'))
    assert.deepEqual(op(requetes[0], 'select').args, ['*'])
    assert.deepEqual(ops(requetes[0], 'order').map((o) => o.args), [['date_constat', { ascending: false }], ['id', { ascending: false }]])
    const ids = res.map((r) => r.id)
    assert.equal(new Set(ids).size, ids.length, 'aucun doublon')
    assert.ok(ids.includes(1501) && ids.includes(2500) && ids.includes(1))
  })

  test('une seule page quand il y a moins de 1000 lignes', async () => {
    const requetes = fauxClient(() => ({ data: [{ id: 1 }, { id: 2 }], error: null }))
    assert.equal((await api.fetchReclamations()).length, 2)
    assert.equal(requetes.length, 1)
  })

  test('lit TOUTES les colonnes de la vue (select *) : les colonnes de l’étape 3 passent telles quelles', async () => {
    const ligne = {
      id: 7,
      date_constat: '2026-10-01',
      statut: 'deduite',
      date_deduit: '2026-12-15T10:00:00+00:00',
      bl_deduit: '260018000',
      montant_deduit_eur: 4.29,
      date_mise_en_stock: null,
      ref_mise_en_stock: null,
      pa_mise_en_stock_fcfa: null,
      pv_mise_en_stock_fcfa: null,
    }
    const autre = { id: 8, date_constat: '2026-10-01', statut: 'mise_en_stock', date_mise_en_stock: '2026-12-15T11:00:00+00:00', ref_mise_en_stock: 'RECL261215', pa_mise_en_stock_fcfa: 1500, pv_mise_en_stock_fcfa: 2500 }
    const requetes = fauxClient(() => ({ data: [ligne, autre], error: null }))
    const res = await api.fetchReclamations()
    assert.deepEqual(op(requetes[0], 'select').args, ['*'])
    assert.deepEqual(res, [ligne, autre])
    assert.equal(res[0].montant_deduit_eur, 4.29)
    assert.equal(res[1].pv_mise_en_stock_fcfa, 2500)
  })

  test('table vide', async () => {
    fauxClient(() => ({ data: [], error: null }))
    assert.deepEqual(await api.fetchReclamations(), [])
  })

  test('erreur Supabase : message lisible avec le détail', async () => {
    fauxClient(() => ({ data: null, error: { message: 'relation "reclamations_suivi" does not exist', code: '42P01' } }))
    await assert.rejects(api.fetchReclamations(), /n’existe pas encore/)
    fauxClient(() => ({ data: null, error: { message: 'boom' } }))
    await assert.rejects(api.fetchReclamations(), /Impossible de lire les réclamations : boom/)
  })
})

describe('lectures de bl_lines', () => {
  test('fetchRecentBls : dédoublonne les lignes en BL, s’arrête dès que la limite est atteinte', async () => {
    const ligne = (ref, i) => ({ bl_reference: ref, supplier_name: 'Toko', created_at: `2026-12-0${i}T10:00:00Z` })
    // Page pleine (1000 lignes) de seulement 3 BL.
    const page1 = Array.from({ length: 1000 }, (_, i) => ligne(`F-${(i % 3) + 1}`, (i % 3) + 1))
    const requetes = fauxClient((requete) => {
      const [de] = op(requete, 'range').args
      return { data: de === 0 ? page1 : [ligne('F-9', 1)], error: null }
    })
    const deux = await api.fetchRecentBls(2)
    assert.equal(deux.length, 2)
    assert.equal(requetes.length, 1, 'limite atteinte dès la première page : pas de seconde lecture')
    assert.equal(requetes[0].table, 'bl_lines')
    assert.deepEqual(ops(requetes[0], 'order').map((o) => o.args), [['created_at', { ascending: false }], ['id', { ascending: false }]])

    const tous = await api.fetchRecentBls(60)
    assert.deepEqual(tous.map((b) => b.bl_reference), ['F-1', 'F-2', 'F-3', 'F-9'])
    assert.ok(tous.every((b) => b.supplier_name === 'Toko'))
  })

  test('fetchBlLines : filtre sur la facture ET le fournisseur, sans doublon', async () => {
    const lignes = [
      { designation: 'A', code_mediciel: '1', cip: null, qty_livree: 3, prix_achat_eur: 1 },
      { designation: 'A', code_mediciel: '1', cip: null, qty_livree: 3, prix_achat_eur: 1 },
      { designation: 'B', code_mediciel: '2', cip: '9', qty_livree: 1, prix_achat_eur: 2 },
    ]
    const requetes = fauxClient(() => ({ data: lignes, error: null }))
    const res = await api.fetchBlLines(' F-1 ', ' Toko ')
    assert.deepEqual(ops(requetes[0], 'eq').map((o) => o.args), [['bl_reference', 'F-1'], ['supplier_name', 'Toko']])
    assert.deepEqual(op(requetes[0], 'select').args, ['designation, code_mediciel, cip, qty_livree, prix_achat_eur'])
    assert.deepEqual(res.map((l) => l.designation), ['A', 'B'])
    // Sans fournisseur : seulement le filtre sur la facture.
    const requetes2 = fauxClient(() => ({ data: [], error: null }))
    await api.fetchBlLines('F-1')
    assert.deepEqual(ops(requetes2[0], 'eq').map((o) => o.args), [['bl_reference', 'F-1']])
  })

  test('fetchBlLines : référence vide → aucune requête', async () => {
    const requetes = fauxClient(() => ({ data: [], error: null }))
    assert.deepEqual(await api.fetchBlLines('  ', 'Toko'), [])
    assert.equal(requetes.length, 0)
  })

  test('searchProducts : moins de 2 caractères → [] sans requête', async () => {
    const requetes = fauxClient(() => ({ data: [], error: null }))
    assert.deepEqual(await api.searchProducts(''), [])
    assert.deepEqual(await api.searchProducts(' d '), [])
    assert.deepEqual(await api.searchProducts(undefined), [])
    assert.equal(requetes.length, 0)
  })

  test('searchProducts : un filtre ilike par mot, caractères spéciaux neutralisés, 15 produits max', async () => {
    const brut = Array.from({ length: 60 }, (_, i) => ({ designation: `DOLIPRANE ${i % 20}`, code_mediciel: String(i % 20), cip: null, prix_achat_eur: 1, created_at: '2026-12-01' }))
    const requetes = fauxClient(() => ({ data: brut, error: null }))
    const res = await api.searchProducts('  doliprane   1000 ')
    assert.equal(requetes[0].table, 'bl_lines')
    assert.deepEqual(ops(requetes[0], 'ilike').map((o) => o.args), [['designation', '%doliprane%'], ['designation', '%1000%']])
    assert.deepEqual(op(requetes[0], 'limit').args, [300])
    assert.equal(res.length, 15)
    assert.deepEqual(Object.keys(res[0]).sort(), ['cip', 'code_mediciel', 'designation', 'prix_achat_eur'])

    const requetes2 = fauxClient(() => ({ data: [], error: null }))
    await api.searchProducts('50%_x\\')
    assert.deepEqual(op(requetes2[0], 'ilike').args, ['designation', '%50\\%\\_x\\\\%'])
  })

  test('fetchSupplierNames : fiabilité + déjà réclamés, sans doublon, triés', async () => {
    const requetes = fauxClient((requete) => ({
      data:
        requete.table === 'supplier_reliability'
          ? [{ supplier_name: 'Toko' }, { supplier_name: 'Champeaux' }]
          : [{ supplier_name: 'La Poste' }, { supplier_name: 'Toko' }, { supplier_name: ' ' }, { supplier_name: 'champs-élysées' }],
      error: null,
    }))
    const noms = await api.fetchSupplierNames()
    assert.deepEqual(noms, ['Champeaux', 'champs-élysées', 'La Poste', 'Toko'])
    assert.deepEqual(requetes.map((r) => r.table).sort(), ['reclamations', 'supplier_reliability'])
  })
})

describe('fetchLatestPrices', () => {
  const ligneVue = (code, extra = {}) => ({
    code_mediciel: code,
    designation: `PRODUIT ${code}`,
    prix_achat_fcfa: 1000,
    prix_revient_fcfa: 1100,
    supplier_name: 'Champeaux',
    created_at: '2026-12-01T10:00:00+00:00',
    ...extra,
  })

  test('liste vide, absente ou sans code utilisable → {} sans aucune requête', async () => {
    const requetes = fauxClient(() => ({ data: [], error: null }))
    assert.deepEqual(await api.fetchLatestPrices([]), {})
    assert.deepEqual(await api.fetchLatestPrices(undefined), {})
    assert.deepEqual(await api.fetchLatestPrices(null), {})
    assert.deepEqual(await api.fetchLatestPrices('1001'), {}) // pas un tableau
    assert.deepEqual(await api.fetchLatestPrices(['', '   ', null, undefined]), {})
    assert.equal(requetes.length, 0)
  })

  test('une requête sur la vue latest_product_prices, colonnes demandées, filtre .in sur le code', async () => {
    const requetes = fauxClient((requete) => ({ data: op(requete, 'in').args[1].map((c) => ligneVue(c)), error: null }))
    const res = await api.fetchLatestPrices(['3002229', '1001'])
    assert.equal(requetes.length, 1)
    assert.equal(requetes[0].table, 'latest_product_prices')
    assert.deepEqual(op(requetes[0], 'select').args, ['code_mediciel, designation, prix_achat_fcfa, prix_revient_fcfa, supplier_name, created_at'])
    assert.deepEqual(op(requetes[0], 'in').args, ['code_mediciel', ['3002229', '1001']])
    assert.deepEqual(Object.keys(res).sort(), ['1001', '3002229'])
    assert.deepEqual(res['3002229'], ligneVue('3002229'))
  })

  test('paquets de 100 codes, codes dédoublonnés et nettoyés (texte, nombre, espaces, vides)', async () => {
    const codes = Array.from({ length: 230 }, (_, i) => String(1000 + i))
    const entree = [...codes, ' 1000 ', 1000, '1001', '', '  ', null, undefined, 1230]
    const requetes = fauxClient((requete) => ({ data: op(requete, 'in').args[1].map((c) => ligneVue(c)), error: null }))
    const res = await api.fetchLatestPrices(entree)
    assert.equal(requetes.length, 3)
    const paquets = requetes.map((r) => op(r, 'in').args[1])
    assert.deepEqual(paquets.map((p) => p.length), [100, 100, 31]) // 230 + le code 1230 = 231 codes distincts
    assert.deepEqual(paquets.flat(), [...codes, '1230'])
    assert.ok(requetes.every((r) => r.table === 'latest_product_prices' && op(r, 'in').args[0] === 'code_mediciel'))
    assert.equal(Object.keys(res).length, 231)
  })

  test('un code jamais acheté est simplement absent du résultat', async () => {
    fauxClient(() => ({ data: [ligneVue('1001')], error: null }))
    const res = await api.fetchLatestPrices(['1001', '2002'])
    assert.deepEqual(Object.keys(res), ['1001'])
    assert.equal(res['2002'], undefined)
  })

  test('clé = code nettoyé ; lignes sans code ignorées ; réponse vide ou nulle', async () => {
    fauxClient(() => ({ data: [ligneVue(' 1001 '), ligneVue(null), ligneVue(''), null], error: null }))
    assert.deepEqual(Object.keys(await api.fetchLatestPrices(['1001'])), ['1001'])
    fauxClient(() => ({ data: null, error: null }))
    assert.deepEqual(await api.fetchLatestPrices(['1001']), {})
  })

  test('un code « __proto__ » ne détourne pas l’objet renvoyé', async () => {
    fauxClient(() => ({ data: [ligneVue('__proto__')], error: null }))
    const res = await api.fetchLatestPrices(['__proto__'])
    assert.equal(Object.getPrototypeOf(res), Object.prototype)
    assert.ok(Object.hasOwn(res, '__proto__'))
    assert.equal(res.toString, Object.prototype.toString)
  })

  test('erreur Supabase : message lisible avec le détail', async () => {
    fauxClient(() => ({ data: null, error: { message: 'boom' } }))
    await assert.rejects(api.fetchLatestPrices(['1001']), /Impossible de lire les derniers prix connus : boom/)
    fauxClient(() => ({ data: null, error: { message: 'relation "latest_product_prices" does not exist', code: '42P01' } }))
    await assert.rejects(api.fetchLatestPrices(['1001']), /n’existe pas encore/)
  })

  test('réseau coupé : message lisible', async () => {
    fauxClient(() => {
      throw new TypeError('Failed to fetch')
    })
    await assert.rejects(api.fetchLatestPrices(['1001']), /ne répond pas/)
  })

  test('erreur sur un paquet : toute la lecture échoue (jamais un résultat partiel)', async () => {
    const codes = Array.from({ length: 150 }, (_, i) => String(i + 1))
    const requetes = fauxClient((requete, n) => (n === 2 ? { data: null, error: { message: 'timeout' } } : { data: op(requete, 'in').args[1].map((c) => ligneVue(c)), error: null }))
    await assert.rejects(api.fetchLatestPrices(codes), /ne répond pas/)
    assert.equal(requetes.length, 2)
  })

  test('lecture seule : uniquement select + in', async () => {
    const requetes = fauxClient(() => ({ data: [], error: null }))
    await api.fetchLatestPrices(Array.from({ length: 120 }, (_, i) => String(i)))
    assert.deepEqual([...new Set(nomsOps(requetes))].sort(), ['in', 'select'])
  })
})

describe('append-only : aucune modification ni suppression', () => {
  test('aucun update / delete / upsert dans tout ce que l’API envoie', async () => {
    const requetes = fauxClient((requete) => {
      const ins = op(requete, 'insert')
      if (ins) return { data: Array.isArray(ins.args[0]) ? ins.args[0] : ins.args[0], error: null }
      return { data: [], error: null }
    })
    await api.fetchReclamations()
    await api.createReclamation({ supplier_name: 'A', bl_reference: 'F1', designation: 'X', quantite: 1, type: 'facture_non_livre' })
    await api.createConfusion({ facture: { designation: 'A', quantite: 1 }, livre: { designation: 'B', quantite: 1 }, common: { supplier_name: 'S', bl_reference: 'F1' } })
    for (const event of ['relance', 'confirme', 'regle', 'annule']) await api.addEvent([1, 2], { event })
    await api.addEvent([1, 2], { event: 'deduit', bl_reference: 'F-9', montant_eur: 4.29 })
    await api.addEvent([1, 2], { event: 'mis_en_stock', bl_reference: 'RECL261215', prix_achat_fcfa: 1500, prix_vente_fcfa: 2500 })
    await api.fetchLatestPrices(['1001', '1002'])
    await api.fetchRecentBls()
    await api.fetchBlLines('F1', 'S')
    await api.searchProducts('doli')
    await api.fetchSupplierNames()
    const utilises = new Set(nomsOps(requetes))
    for (const interdit of ['update', 'delete', 'upsert', 'rpc']) assert.ok(!utilises.has(interdit), interdit)
    // Les écritures ne visent que les deux tables prévues.
    const tablesEcrites = new Set(requetes.filter((r) => op(r, 'insert')).map((r) => r.table))
    assert.deepEqual([...tablesEcrites].sort(), ['reclamation_events', 'reclamations'])
  })
})
