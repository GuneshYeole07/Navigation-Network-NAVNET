-- Turn-by-turn steps from the routing engine (maneuvers + planned duration of each stretch):
-- spoken cues at real junctions and an ETA that follows the road (routing.service.js).
ALTER TABLE "Trip" ADD COLUMN "routeSteps" JSONB;
