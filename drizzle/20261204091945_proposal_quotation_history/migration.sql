-- One editable Quotation draft per Proposal, plus append-only numbered
-- Quotation revisions. The draft is working state; publishing a revision
-- copies its content into proposal_quotation_revisions and removes the draft
-- in the same transaction.
--
-- Content is JSON text authored by the application (validated and sanitized
-- before every write). The JSON_VALID checks keep corrupted writes out even
-- when a future writer forgets that boundary. No revision update or delete
-- path exists: a saved revision is immutable evidence.
CREATE TABLE `proposal_quotation_drafts` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `proposal_id` int(11) NOT NULL,
  `version` int(11) NOT NULL,
  `content` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `created_by` int(11) NOT NULL,
  `updated_by` int(11) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_proposal_quotation_draft` (`proposal_id`),
  CONSTRAINT `proposal_quotation_drafts_proposal_fk`
    FOREIGN KEY (`proposal_id`) REFERENCES `proposals` (`id`) ON DELETE CASCADE,
  CONSTRAINT `proposal_quotation_drafts_content_json`
    CHECK (JSON_VALID(`content`))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint

CREATE TABLE `proposal_quotation_revisions` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `proposal_id` int(11) NOT NULL,
  `revision_number` int(11) NOT NULL,
  `content` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `created_by` int(11) NOT NULL,
  `saved_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_proposal_quotation_revision` (`proposal_id`, `revision_number`),
  CONSTRAINT `proposal_quotation_revisions_proposal_fk`
    FOREIGN KEY (`proposal_id`) REFERENCES `proposals` (`id`) ON DELETE CASCADE,
  CONSTRAINT `proposal_quotation_revisions_content_json`
    CHECK (JSON_VALID(`content`))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
