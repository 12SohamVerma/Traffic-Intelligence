# AI service on AWS Lambda

The Flask YOLO service (`traffic-backend/ai_api.py`) runs as a container image on AWS Lambda behind a
Function URL. The [AWS Lambda Web Adapter](https://github.com/awslabs/aws-lambda-web-adapter) runs the
Flask app unchanged; Lambda bills per request, so nothing is charged while it is idle.

| Setting | Value |
|---|---|
| Region | `ap-southeast-2` (the only region enabled on the account) |
| Function | `traffic-ai`, 3008 MB (new-account maximum; peak use ~2.6 GB), timeout 120 s |
| Image | ECR `traffic-ai:latest` (lifecycle policy keeps only the newest image) |
| Role | `traffic-ai-lambda-role` (AWSLambdaBasicExecutionRole) |
| Auth | Function URL is public; `ai_api.py` rejects requests without `X-Service-Token` = `AI_SERVICE_TOKEN` |

Measured: cold start ~65 s, warm CCTV detection ~7 s, lane ~6 s.

## Redeploy after changing the AI code

The build context is a staging folder, because the weights are git-ignored and excluded by the root
`.dockerignore`:

```bash
S=/tmp/traffic-ai && rm -rf $S && mkdir -p $S/ai_models
cp deploy/aws-lambda/Dockerfile traffic-backend/ai_api.py $S/
cp traffic-backend/ai_models/*.{py,txt,json,md} $S/ai_models/
cp traffic-backend/ai_models/{CCTVLAST,LaneMangement,Statellite_best}.pt $S/ai_models/

REG=<account-id>.dkr.ecr.ap-southeast-2.amazonaws.com
docker build --platform linux/amd64 --provenance=false -t $REG/traffic-ai:latest $S
aws ecr get-login-password --region ap-southeast-2 | docker login --username AWS --password-stdin $REG
docker push $REG/traffic-ai:latest
aws lambda update-function-code --region ap-southeast-2 --function-name traffic-ai --image-uri $REG/traffic-ai:latest
```

On Git Bash for Windows, prefix `docker run` commands that pass container paths with `MSYS_NO_PATHCONV=1`.
