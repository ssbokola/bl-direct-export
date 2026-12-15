-- Run once in the Supabase SQL Editor, en plus des migrations précédentes.
--
-- Suivi des réclamations fournisseur France (ajouté le 15/12/2026).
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
  event           text not null,          -- 'relance' | 'confirme' | 'regle' | 'annule' (étape 3 : 'deduit', 'mis_en_stock')
  bl_reference    text,                   -- pour 'regle' : facture/livraison où c'est régularisé
  quantite        numeric,
  note            text,
  saisi_par       text,
  constraint reclamation_events_event_valide check (event in ('relance', 'confirme', 'regle', 'annule')),
  constraint reclamation_events_quantite_positive check (quantite is null or (quantite > 0 and quantite <= 100000)),
  constraint reclamation_events_longueurs check (
    (bl_reference is null or length(bl_reference) <= 200)
    and (saisi_par is null or length(saisi_par) <= 100)
    and (note is null or length(note) <= 1000)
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
-- statut : 'annulee' > 'reglee' > 'a_verifier' (ancienne réclamation reprise,
-- sans aucun événement depuis) > 'ouverte'.
create or replace view reclamations_suivi with (security_invoker = true) as
  select r.*,
         coalesce(e.nb_relances, 0) as nb_relances,
         e.derniere_relance,
         e.date_regle,
         e.bl_regle,
         case
           when coalesce(e.annule, false) then 'annulee'
           when coalesce(e.regle, false)  then 'reglee'
           when r.origine = 'reprise' and coalesce(e.nb_events, 0) = 0 then 'a_verifier'
           else 'ouverte'
         end as statut
  from reclamations r
  left join (
    select reclamation_id,
           count(*) as nb_events,
           count(*) filter (where event = 'relance') as nb_relances,
           max(created_at) filter (where event = 'relance') as derniere_relance,
           bool_or(event = 'annule') as annule,
           bool_or(event = 'regle') as regle,
           max(created_at) filter (where event = 'regle') as date_regle,
           (array_agg(bl_reference order by created_at desc) filter (where event = 'regle'))[1] as bl_regle
    from reclamation_events
    group by reclamation_id
  ) e on e.reclamation_id = r.id;

grant select on reclamations_suivi to anon, authenticated;
revoke insert, update, delete, truncate on reclamations_suivi from anon, authenticated;
