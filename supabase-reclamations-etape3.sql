-- Réclamations fournisseur France — ÉTAPE 3 (déduction et mise en stock).
-- À exécuter UNE FOIS dans l'éditeur SQL de Supabase, sur la base qui a déjà
-- reçu supabase-setup-reclamations.sql (étapes 1 et 2). Rejouable sans erreur
-- ni effet de bord : si on a un doute, on peut le relancer.
--
-- Rien n'est supprimé et aucune ligne existante n'est modifiée. Le script :
--   1. ajoute 3 colonnes (vides pour l'existant) au journal reclamation_events :
--      montant_eur (pour 'deduit'), prix_achat_fcfa et prix_vente_fcfa (pour
--      'mis_en_stock') ;
--   2. fait accepter au journal deux nouveaux événements : 'deduit'
--      (déduit sur la facture suivante) et 'mis_en_stock' ;
--   3. ajoute des garde-fous (montants entre 0 et 100 millions, et chaque
--      montant seulement avec l'événement qui le concerne) ;
--   4. met à jour la vue reclamations_suivi : 2 nouveaux statuts, 'deduite' et
--      'mise_en_stock' (ils ne sont PAS actifs), et 7 colonnes en plus, ajoutées
--      à la fin pour ne rien décaler.
--
-- Ordre à respecter : 1) ce script, 2) ensuite seulement, mise en ligne de la
-- nouvelle appli. L'ancienne appli continue de marcher après ce script : elle
-- n'écrit que relance / confirme / regle / annule et lit la vue avec « select * »
-- (les colonnes en plus sont simplement ignorées).
--
-- Même esprit qu'avant : APPEND-ONLY. On garde select + insert, jamais
-- update/delete ; l'état d'une réclamation reste le dernier mot de son journal.

-- Pas de begin/commit : envoyé d'un seul bloc, Postgres exécute tout ou rien ;
-- et si l'éditeur l'exécutait en plusieurs morceaux, une erreur au milieu se
-- répare en relançant le script (chaque étape est rejouable, et l'ancienne
-- appli marche à chaque étape intermédiaire).

-- 1. Nouvelles colonnes du journal (vides pour tous les événements existants).
alter table reclamation_events
  add column if not exists montant_eur     numeric,  -- 'deduit' : montant déduit, en euros (quantité × prix unitaire HT facturé)
  add column if not exists prix_achat_fcfa numeric,  -- 'mis_en_stock' : prix d'achat retenu, en FCFA
  add column if not exists prix_vente_fcfa numeric;  -- 'mis_en_stock' : prix de vente retenu, en FCFA

-- 2 et 3. Contraintes. On retire l'ancienne liste d'événements pour en poser
-- une plus large, dans la même commande (il n'y a donc jamais d'instant sans
-- garde-fou) ; les autres sont retirées puis reposées pour que le script
-- puisse être rejoué.
alter table reclamation_events
  drop constraint if exists reclamation_events_event_valide,
  drop constraint if exists reclamation_events_montant_valide,
  drop constraint if exists reclamation_events_prix_achat_valide,
  drop constraint if exists reclamation_events_prix_vente_valide,
  drop constraint if exists reclamation_events_champs_coherents,
  add constraint reclamation_events_event_valide
    check (event in ('relance', 'confirme', 'regle', 'annule', 'deduit', 'mis_en_stock')),
  add constraint reclamation_events_montant_valide
    check (montant_eur is null or (montant_eur >= 0 and montant_eur <= 100000000)),
  add constraint reclamation_events_prix_achat_valide
    check (prix_achat_fcfa is null or (prix_achat_fcfa >= 0 and prix_achat_fcfa <= 100000000)),
  add constraint reclamation_events_prix_vente_valide
    check (prix_vente_fcfa is null or (prix_vente_fcfa >= 0 and prix_vente_fcfa <= 100000000)),
  -- Cohérence : un montant en euros n'a de sens que pour 'deduit', des prix en
  -- FCFA que pour 'mis_en_stock'. Évite qu'une erreur de l'appli range un
  -- montant dans le mauvais événement.
  add constraint reclamation_events_champs_coherents
    check (
      (montant_eur is null or event = 'deduit')
      and ((prix_achat_fcfa is null and prix_vente_fcfa is null) or event = 'mis_en_stock')
    );

-- 4. Vue : CREATE OR REPLACE ne change rien aux colonnes existantes (mêmes
-- noms, même ordre, mêmes types) ; les 7 nouvelles sont à la fin, après statut.
-- security_invoker conservé : la vue applique les policies de l'appelant.
-- statut : 'annulee' > 'reglee' > 'deduite' > 'mise_en_stock' > 'a_verifier'
-- (ancienne réclamation reprise, sans aucun événement depuis) > 'ouverte'.
-- 'deduite' et 'mise_en_stock' ne sont pas actifs (actives = ouverte + a_verifier).
-- Les colonnes date_*/bl_*/… donnent la valeur du DERNIER événement concerné
-- (à date égale, le plus récent par id : plusieurs événements peuvent partir
-- dans le même insert, donc avec le même created_at).
create or replace view reclamations_suivi with (security_invoker = true) as
  select r.*,
         coalesce(e.nb_relances, 0) as nb_relances,
         e.derniere_relance,
         e.date_regle,
         e.bl_regle,
         case
           when coalesce(e.annule, false) then 'annulee'
           when coalesce(e.regle, false)  then 'reglee'
           when coalesce(e.deduit, false) then 'deduite'
           when coalesce(e.mis_en_stock, false) then 'mise_en_stock'
           when r.origine = 'reprise' and coalesce(e.nb_events, 0) = 0 then 'a_verifier'
           else 'ouverte'
         end as statut,
         e.date_deduit,
         e.bl_deduit,
         e.montant_deduit_eur,
         e.date_mise_en_stock,
         e.ref_mise_en_stock,
         e.pa_mise_en_stock_fcfa,
         e.pv_mise_en_stock_fcfa
  from reclamations r
  left join (
    select reclamation_id,
           count(*) as nb_events,
           count(*) filter (where event = 'relance') as nb_relances,
           max(created_at) filter (where event = 'relance') as derniere_relance,
           bool_or(event = 'annule') as annule,
           bool_or(event = 'regle') as regle,
           max(created_at) filter (where event = 'regle') as date_regle,
           (array_agg(bl_reference order by created_at desc, id desc) filter (where event = 'regle'))[1] as bl_regle,
           bool_or(event = 'deduit') as deduit,
           max(created_at) filter (where event = 'deduit') as date_deduit,
           (array_agg(bl_reference order by created_at desc, id desc) filter (where event = 'deduit'))[1] as bl_deduit,
           (array_agg(montant_eur order by created_at desc, id desc) filter (where event = 'deduit'))[1] as montant_deduit_eur,
           bool_or(event = 'mis_en_stock') as mis_en_stock,
           max(created_at) filter (where event = 'mis_en_stock') as date_mise_en_stock,
           (array_agg(bl_reference order by created_at desc, id desc) filter (where event = 'mis_en_stock'))[1] as ref_mise_en_stock,
           (array_agg(prix_achat_fcfa order by created_at desc, id desc) filter (where event = 'mis_en_stock'))[1] as pa_mise_en_stock_fcfa,
           (array_agg(prix_vente_fcfa order by created_at desc, id desc) filter (where event = 'mis_en_stock'))[1] as pv_mise_en_stock_fcfa
    from reclamation_events
    group by reclamation_id
  ) e on e.reclamation_id = r.id;

-- Droits : inchangés (CREATE OR REPLACE les conserve ; on les réaffirme).
-- Vue en lecture seule ; tables en select + insert seulement.
grant select on reclamations_suivi to anon, authenticated;
revoke insert, update, delete, truncate on reclamations_suivi from anon, authenticated;
revoke update, delete, truncate on reclamations, reclamation_events from anon, authenticated;

-- Contrôle (lecture seule) : doit donner les mêmes nombres qu'avant le script
-- (aucun statut 'deduite' ou 'mise_en_stock' tant que la nouvelle appli n'a rien enregistré).
select statut, count(*) as nb from reclamations_suivi group by statut order by statut;
