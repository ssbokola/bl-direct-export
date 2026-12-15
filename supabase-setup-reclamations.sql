-- Run once in the Supabase SQL Editor, en plus des migrations précédentes.
--
-- Suivi des réclamations fournisseur France (ajouté le 15/12/2026).
--
-- Ce fichier donne directement l'ÉTAT FINAL (étapes 1 à 3) : à lancer sur une
-- base où les réclamations n'existent pas encore. Sur une base qui a déjà reçu
-- l'étape 1 ou 2 (cas de la production), ne PAS le relancer : exécuter
-- supabase-reclamations-etape3.sql, qui amène la base au même état sans rien
-- supprimer.
--
-- Deux types seulement : 'facture_non_livre' (sur la facture, pas reçu) et
-- 'livre_non_facture' (reçu, pas sur la facture). Une « confusion » de
-- produit = deux lignes liées par le même `groupe_confusion`.
--
-- Même esprit que bl_lines : outil d'équipe sans authentification, donc
-- APPEND-ONLY — select + insert seulement, jamais update/delete. L'état d'une
-- réclamation n'est pas une colonne qu'on modifie : c'est le dernier mot de
-- son journal (`reclamation_events`), lu par la vue `reclamations_suivi`.
-- L'historique complet reste donc toujours consultable.
--
-- Étape 3 (15/12/2026) : passé 60 jours, un facturé non livré est DÉDUIT de la
-- facture suivante du fournisseur (événement 'deduit', montant en euros) et un
-- livré non facturé est MIS EN STOCK (événement 'mis_en_stock', prix d'achat et
-- de vente en FCFA).

create table if not exists reclamations (
  id                bigint generated always as identity primary key,
  created_at        timestamptz not null default now(),
  supplier_name     text not null,
  bl_reference      text not null,        -- n° de facture/BL concerné (ou libellé de livraison pour une reprise)
  type              text not null,
  groupe_confusion  uuid,                 -- identique sur les 2 lignes d'une confusion de produit
  code_mediciel     text,
  cip               text,
  designation       text not null,
  quantite          numeric not null,
  prix_eur          numeric,              -- prix unitaire HT connu (facture, ou dernier prix connu) — sert au montant à déduire
  date_constat      date not null default current_date,
  saisi_par         text,
  note              text,
  origine           text not null default 'appli',
  constraint reclamations_type_valide        check (type in ('facture_non_livre', 'livre_non_facture')),
  constraint reclamations_origine_valide     check (origine in ('appli', 'reprise')),
  constraint reclamations_quantite_positive  check (quantite > 0 and quantite <= 100000),
  constraint reclamations_prix_positif       check (prix_eur is null or prix_eur >= 0),
  constraint reclamations_supplier_not_blank check (btrim(supplier_name) <> ''),
  constraint reclamations_bl_not_blank       check (btrim(bl_reference) <> ''),
  constraint reclamations_designation_not_blank check (btrim(designation) <> ''),
  constraint reclamations_longueurs          check (
    length(supplier_name) <= 200 and length(bl_reference) <= 200 and length(designation) <= 300
    and (saisi_par is null or length(saisi_par) <= 100)
    and (note is null or length(note) <= 1000)
  )
);

create index if not exists reclamations_supplier_idx on reclamations (supplier_name);
create index if not exists reclamations_groupe_idx   on reclamations (groupe_confusion);

create table if not exists reclamation_events (
  id              bigint generated always as identity primary key,
  created_at      timestamptz not null default now(),
  reclamation_id  bigint not null references reclamations(id),
  event           text not null,          -- 'relance' | 'confirme' | 'regle' | 'annule' | 'deduit' | 'mis_en_stock'
  bl_reference    text,                   -- 'regle' : facture/livraison où c'est régularisé ; 'deduit' : facture sur laquelle on déduit ; 'mis_en_stock' : référence du fichier d'entrée en stock
  quantite        numeric,
  note            text,
  saisi_par       text,
  -- Étape 3 (placées en dernier, comme dans la migration, pour une structure identique).
  montant_eur     numeric,                -- 'deduit' seulement : montant déduit, en euros (quantité × prix unitaire HT facturé)
  prix_achat_fcfa numeric,                -- 'mis_en_stock' seulement : prix d'achat retenu, en FCFA
  prix_vente_fcfa numeric,                -- 'mis_en_stock' seulement : prix de vente retenu, en FCFA
  constraint reclamation_events_event_valide check (event in ('relance', 'confirme', 'regle', 'annule', 'deduit', 'mis_en_stock')),
  constraint reclamation_events_quantite_positive check (quantite is null or (quantite > 0 and quantite <= 100000)),
  constraint reclamation_events_longueurs check (
    (bl_reference is null or length(bl_reference) <= 200)
    and (saisi_par is null or length(saisi_par) <= 100)
    and (note is null or length(note) <= 1000)
  ),
  constraint reclamation_events_montant_valide     check (montant_eur is null or (montant_eur >= 0 and montant_eur <= 100000000)),
  constraint reclamation_events_prix_achat_valide  check (prix_achat_fcfa is null or (prix_achat_fcfa >= 0 and prix_achat_fcfa <= 100000000)),
  constraint reclamation_events_prix_vente_valide  check (prix_vente_fcfa is null or (prix_vente_fcfa >= 0 and prix_vente_fcfa <= 100000000)),
  -- Un montant en euros n'a de sens que pour 'deduit', des prix en FCFA que
  -- pour 'mis_en_stock' : évite qu'une erreur de l'appli le range ailleurs.
  constraint reclamation_events_champs_coherents   check (
    (montant_eur is null or event = 'deduit')
    and ((prix_achat_fcfa is null and prix_vente_fcfa is null) or event = 'mis_en_stock')
  )
);

create index if not exists reclamation_events_rec_idx on reclamation_events (reclamation_id);

alter table reclamations       enable row level security;
alter table reclamation_events enable row level security;

create policy "anon can read reclamations"
  on reclamations for select using (true);
create policy "anon can insert reclamations"
  on reclamations for insert with check (true);

create policy "anon can read reclamation_events"
  on reclamation_events for select using (true);
create policy "anon can insert reclamation_events"
  on reclamation_events for insert with check (true);

-- Ceinture et bretelles : pas de policy update/delete, mais on retire aussi
-- les droits (Supabase les accorde par défaut aux rôles API).
revoke update, delete, truncate on reclamations, reclamation_events from anon, authenticated;

-- Une ligne par réclamation avec son état courant. security_invoker : la vue
-- applique les policies de l'appelant (sinon elle s'exécuterait avec les
-- droits du propriétaire et, étant simple, pourrait servir à écrire en
-- contournant la RLS).
-- statut : 'annulee' > 'reglee' > 'deduite' > 'mise_en_stock' > 'a_verifier'
-- (ancienne réclamation reprise, sans aucun événement depuis) > 'ouverte'.
-- 'deduite' et 'mise_en_stock' (étape 3) ne sont pas actifs : actives =
-- ouverte + a_verifier. Les 7 colonnes de l'étape 3 sont à la fin, après statut ;
-- chacune donne la valeur du DERNIER événement concerné (à date égale, le plus
-- récent par id : plusieurs événements peuvent partir dans le même insert,
-- donc avec le même created_at).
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

grant select on reclamations_suivi to anon, authenticated;
revoke insert, update, delete, truncate on reclamations_suivi from anon, authenticated;
