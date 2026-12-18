import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { compterLignes, contenuFichier, etapeAccessible, lignesSansPrix } from './blGuards.js'

describe('compterLignes', () => {
  const l = (status, med = 'PRODUIT') => ({ status, med })

  test('une ligne décidée par une personne est traitée', () => {
    for (const status of ['manual', 'validated']) {
      assert.deepEqual(compterLignes([l(status)]), { resolved: 1, remaining: 0, autoCount: 0 }, status)
    }
  })

  test('une ligne exclue est traitée', () => {
    assert.deepEqual(compterLignes([l('excluded', null)]), { resolved: 1, remaining: 0, autoCount: 0 })
  })

  test('une ligne « À vérifier » reste à traiter, même avec un produit proposé', () => {
    assert.deepEqual(compterLignes([l('warning')]), { resolved: 0, remaining: 1, autoCount: 0 })
  })

  test('une ligne sans correspondance reste à traiter', () => {
    assert.deepEqual(compterLignes([l('error', null)]), { resolved: 0, remaining: 1, autoCount: 0 })
  })

  test('un appariement auto ou déjà vu est apparié mais attend d’être relu', () => {
    assert.deepEqual(compterLignes([l('auto'), l('seen')]), { resolved: 2, remaining: 0, autoCount: 2 })
  })

  test('un BL mêlé : chaque ligne compte une fois', () => {
    const lignes = [l('manual'), l('warning'), l('error', null), l('auto'), l('excluded', null)]
    assert.deepEqual(compterLignes(lignes), { resolved: 3, remaining: 2, autoCount: 1 })
  })
})

const pret = { remaining: 0, autoCount: 0, taux: 682, coefficient: 1.53 }

describe('etapeAccessible', () => {
  test('tout est prêt : export ouvert', () => {
    assert.equal(etapeAccessible(pret), 5)
  })

  test('une ligne à traiter : on reste au matching, même avec un taux', () => {
    assert.equal(etapeAccessible({ ...pret, remaining: 1 }), 2)
  })

  test('des appariements auto non relus : on reste au matching', () => {
    assert.equal(etapeAccessible({ ...pret, autoCount: 3 }), 2)
  })

  test('sans taux : on s’arrête à la conversion', () => {
    for (const taux of [null, undefined, 0, -5, NaN]) {
      assert.equal(etapeAccessible({ ...pret, taux }), 3, `taux=${taux}`)
    }
  })

  test('sans coefficient : on s’arrête à la validation', () => {
    for (const coefficient of [0, -1, NaN]) {
      assert.equal(etapeAccessible({ ...pret, coefficient }), 4, `coefficient=${coefficient}`)
    }
  })
})

describe('lignesSansPrix', () => {
  const ok = { idx: 0, pa: 1200, pv: 1840 }

  test('des prix positifs passent', () => {
    assert.deepEqual(lignesSansPrix([ok]), [])
  })

  test('achat à 0, vente à 0 ou prix illisible : la ligne est signalée', () => {
    const rows = [
      ok,
      { idx: 1, pa: 0, pv: 1840 },
      { idx: 2, pa: 1200, pv: 0 },
      { idx: 3, pa: 0.4, pv: 5 }, // le fichier Médiciel arrondit : 0,4 F devient 0
      { idx: 4, pa: NaN, pv: 1840 },
      { idx: 5, pa: 1200, pv: undefined },
    ]
    assert.deepEqual(lignesSansPrix(rows).map((r) => r.idx), [1, 2, 3, 4, 5])
  })
})

describe('contenuFichier', () => {
  const rows = [{ code: 'A', cmd: 2, livre: 2, pa: 1200, pv: 1840, tva: 0 }]

  test('même fichier, même contenu — y compris un écart invisible après arrondi', () => {
    assert.equal(contenuFichier(rows), contenuFichier([{ ...rows[0], pa: 1200.3 }]))
  })

  test('un prix, une quantité, un code ou une ligne qui change : le fichier a changé', () => {
    for (const autre of [{ pa: 1300 }, { pv: 1900 }, { livre: 1 }, { cmd: 3 }, { code: 'B' }, { tva: 18 }]) {
      assert.notEqual(contenuFichier(rows), contenuFichier([{ ...rows[0], ...autre }]), JSON.stringify(autre))
    }
    assert.notEqual(contenuFichier(rows), contenuFichier([]))
  })
})
