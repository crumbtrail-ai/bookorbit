ALTER TABLE "collections" ADD COLUMN "color" varchar(20);--> statement-breakpoint
DROP INDEX "collections_public_display_name_idx";
