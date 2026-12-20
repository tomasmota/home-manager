const group = (expect, commands, options) => commands.map(command => ({ command, expect, ...options }));

export default [
  // REST transfers: the host, method and resource path matter, not text in a payload.
  ...group("allow", [
    "curl -fsS https://container.googleapis.com/v1/projects/example-prod/locations/us-central1/clusters/main",
    "curl -I --url https://storage.googleapis.com/example-prod-data/log",
    "curl -G --data-urlencode 'filter=delete' https://compute.googleapis.com/compute/v1/projects/example-prod/zones",
    "curl --data-binary @filter.json https://logging.googleapis.com/v2/entries:list",
    "curl -X POST -d '{}' https://cloudresourcemanager.googleapis.com/v3/organizations/123:getIamPolicy",
    "curl -XDELETE https://cloudresourcemanager.googleapis.com.example.invalid/v3/projects/example-dev",
    "curl -d https://cloudresourcemanager.googleapis.com/v3/projects/example-dev http://localhost:8080/echo",
    "curl -T report.csv https://storage.googleapis.com/example-dev-data/reports/report.csv",
    "curl -XPOST https://compute.googleapis.com/compute/v1/projects/example-dev/zones/us-central1-a/instances/api/start",
    "curl -X DELETE https://compute.googleapis.com/compute/v1/projects/example-dev/zones/us-central1-a/instances/api",
  ]),
  ...group("ask", [
    "curl --upload-file report.csv https://example-prod-data.storage.googleapis.com/report.csv",
    "curl -X DELETE https://compute.googleapis.com/compute/v1/projects/example-prod/zones/us-central1-a/instances/api",
    "curl --data-raw @message.json --url=https://pubsub.googleapis.com/v1/projects/example-control/topics/events:publish",
    "curl --json @job.json https://bigquery.googleapis.com/bigquery/v2/projects/example-dev/jobs",
    "curl --request PATCH --data @update.json https://run.googleapis.com/v2/projects/example-prod/locations/us-central1/services/api",
    "curl -XDELETE https://storage.googleapis.com/example-dev-data/log --next -T log https://storage.googleapis.com/example-prod-data/log",
  ]),
  ...group("deny", [
    "curl -fsSXDELETE --url https://cloudresourcemanager.googleapis.com/v3/projects/example-dev",
    "curl -d @policy.json https://cloudresourcemanager.googleapis.com/v3/organizations/123:setIamPolicy",
    "curl -X PATCH https://cloudresourcemanager.googleapis.com/v3/folders/123",
    "curl -XPUT -d @link.json https://cloudbilling.googleapis.com/v1/projects/example-dev/billingInfo",
    "curl --request=DELETE https://container.googleapis.com/v1/projects/example-prod/locations/us-central1/clusters/main",
    "curl -X DELETE https://container.googleapis.com/v1/projects/example-prod/locations/us-central1/clusters/main/nodePools/workers",
    "curl -X DELETE https://sqladmin.googleapis.com/sql/v1beta4/projects/example-prod/instances/api",
    "curl -X DELETE https://alloydb.googleapis.com/v1/projects/example-prod/locations/us-central1/clusters/main",
    "curl -X DELETE https://storage.googleapis.com/storage/v1/b/example-dev-data --url https://storage.googleapis.com/storage/v1/b/example-prod-data",
    "curl -X DELETE https://secretmanager.googleapis.com/v1/projects/example-prod/secrets/app --next -I https://example.invalid",
    "curl -XDELETE 'https://compute.googleapis.com/compute/v1/projects/example-prod/zones/us-central1-a/disks/db?requestId=123'",
    "curl -d '{}' https://cloudkms.googleapis.com/v1/projects/example-prod/locations/global/keyRings/app/cryptoKeys/data/cryptoKeyVersions/2:destroy",
  ]),
  ...group("ask", [
    "curl -X DELETE https://example-playground-data.storage.googleapis.com/log",
    "curl -X DELETE https://container.googleapis.com/v1/projects/example-dev/locations/us-central1/clusters/main/nodePools/workers",
    "curl -X DELETE https://sqladmin.googleapis.com/v1/projects/example-dev/instances/api",
  ], { off: "allow" }),
];
