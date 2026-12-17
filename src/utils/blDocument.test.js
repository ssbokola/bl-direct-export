import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextDocumentId } from '../blDocument.js'

// Deux BL avec le même identifiant s'écrasent l'un l'autre : un BL perdu et
// des lignes en double dans le fichier Médiciel.
test('un identifiant de BL est neuf, et n’est jamais repris', () => {
  assert.equal(nextDocumentId([{ id: 1 }, { id: 3 }]), 4)
  // Des BL déjà là (retour sur l'import) : on continue après eux.
  assert.equal(nextDocumentId([{ id: 1 }, { id: 9 }]), 10)
  // Un BL retiré ne rend pas son identifiant : une lecture encore en cours pour
  // lui ne doit pas remplir le suivant.
  assert.equal(nextDocumentId([{ id: 1 }]), 11)
})
