import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { StackProps, Fn, RemovalPolicy } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53_targets from 'aws-cdk-lib/aws-route53-targets';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as s3 from 'aws-cdk-lib/aws-s3';
// Construct imports
import { SecurityGroups } from './constructs/security-groups';
import { Alb } from './constructs/alb';
import { ContainerService } from './constructs/container-service';
import { CloudFront } from './constructs/cloudfront';
import { TerrainCloudFront } from './constructs/terrain-cloudfront';
import { DisplayCloudFront } from './constructs/display-cloudfront';
import { ApiAuth } from './constructs/api-auth';
import { SitRepLambda } from './constructs/sitrep-lambda';
import { SarEngine } from './constructs/sar-engine';
import { TerrainProxy } from './constructs/terrain-proxy';

// Utility imports
import { ContextEnvironmentConfig } from './stack-config';
import { createBaseImportValue, BASE_EXPORT_NAMES } from './cloudformation-imports';

export interface UtilsInfraStackProps extends StackProps {
  environment: 'prod' | 'dev-test';
  envConfig: ContextEnvironmentConfig;
}

/**
 * Main CDK stack for Utils Infrastructure
 */
export class UtilsInfraStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: UtilsInfraStackProps) {
    super(scope, id, {
      ...props,
      description: 'Utils Infrastructure - Multiple Docker containers on ECS Fargate with ALB',
    });

    const { environment, envConfig } = props;
    const stackNameComponent = envConfig.stackName;
    const region = cdk.Stack.of(this).region;

    // =================
    // IMPORT BASE INFRASTRUCTURE RESOURCES
    // =================

    // Import VPC from base-infra
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'ImportedVpc', {
      vpcId: Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.VPC_ID)),
      availabilityZones: [region + 'a', region + 'b'],
      privateSubnetIds: [
        Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.SUBNET_PRIVATE_A)),
        Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.SUBNET_PRIVATE_B))
      ],
      publicSubnetIds: [
        Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.SUBNET_PUBLIC_A)),
        Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.SUBNET_PUBLIC_B))
      ]
    });

    // Import ECS cluster from base-infra
    const ecsCluster = ecs.Cluster.fromClusterAttributes(this, 'ImportedEcsCluster', {
      clusterName: `TAK-${stackNameComponent}-BaseInfra`,
      clusterArn: Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ECS_CLUSTER)),
      vpc: vpc
    });

    // Import SSL certificate from base-infra
    const certificate = acm.Certificate.fromCertificateArn(this, 'ImportedCertificate',
      Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.CERTIFICATE_ARN))
    );

    // Import Route53 hosted zone from base-infra
    const hostedZone = route53.HostedZone.fromHostedZoneAttributes(this, 'ImportedHostedZone', {
      hostedZoneId: Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.HOSTED_ZONE_ID)),
      zoneName: Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.HOSTED_ZONE_NAME)),
    });

    // =================
    // CREATE SECURITY GROUPS
    // =================

    const securityGroups = new SecurityGroups(this, 'SecurityGroups', {
      vpc,
      stackNameComponent,
    });

    // =================
    // CREATE EFS FILE SYSTEM
    // =================

    const efsFileSystem = new efs.FileSystem(this, 'EfsFileSystem', {
      vpc,
      encrypted: true,
      performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
      throughputMode: efs.ThroughputMode.BURSTING,
      removalPolicy: envConfig.general.removalPolicy === 'DESTROY' ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN,
      securityGroup: securityGroups.efs,
      fileSystemPolicy: iam.PolicyDocument.fromJson({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: {
              AWS: '*'
            },
            Action: [
              'elasticfilesystem:ClientMount',
              'elasticfilesystem:ClientWrite',
              'elasticfilesystem:ClientRootAccess'
            ],
            Condition: {
              Bool: {
                'elasticfilesystem:AccessedViaMountTarget': 'true'
              }
            }
          }
        ]
      })
    });

    // Create EFS access point for ais-proxy
    const aisProxyAccessPoint = new efs.AccessPoint(this, 'AisProxyAccessPoint', {
      fileSystem: efsFileSystem,
      posixUser: {
        uid: '1001',
        gid: '1001'
      },
      path: '/ais-proxy',
      createAcl: {
        ownerUid: '1001',
        ownerGid: '1001',
        permissions: '755'
      }
    });

    // Create EFS access point for tileserver-gl
    const tileserverAccessPoint = new efs.AccessPoint(this, 'TileserverAccessPoint', {
      fileSystem: efsFileSystem,
      posixUser: {
        uid: '1001',
        gid: '1001'
      },
      path: '/tiles',
      createAcl: {
        ownerUid: '1001',
        ownerGid: '1001',
        permissions: '755'
      }
    });

    // =================
    // CREATE API AUTHENTICATION
    // =================

    const apiAuth = new ApiAuth(this, 'ApiAuth', {
      environment,
      contextConfig: envConfig,
    });

    // =================
    // CREATE APPLICATION LOAD BALANCER
    // =================

    const alb = new Alb(this, 'Alb', {
      environment,
      contextConfig: envConfig,
      vpc,
      certificate,
      hostedZone,
      albSecurityGroup: securityGroups.alb,
    });

    // =================
    // CREATE IAM ROLES
    // =================

    // Task execution role
    const taskExecutionRole = new iam.Role(this, 'TaskExecutionRole', {
      roleName: `TAK-${stackNameComponent}-Utils-task-execution`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
      ],
    });

    // Task role
    const taskRole = new iam.Role(this, 'TaskRole', {
      roleName: `TAK-${stackNameComponent}-Utils-task`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    // Add ECS Exec permissions if enabled
    if (envConfig.ecs.enableEcsExec) {
      taskRole.addManagedPolicy(
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')
      );
    }

    // Grant S3 access to config bucket for API keys
    const configBucketArn = Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ENV_CONFIG_BUCKET));
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['s3:GetObject'],
      resources: [`${configBucketArn}/*`],
    }));
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['s3:ListBucket'],
      resources: [configBucketArn],
    }));

    // Grant KMS decrypt permissions for S3 bucket
    const kmsKeyArn = Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.KMS_KEY));
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['kms:Decrypt'],
      resources: [kmsKeyArn],
    }));

    // S3 permissions already granted above for config bucket access

    // Add EFS permissions for task role (needed for ais-proxy and tileserver-gl)
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'elasticfilesystem:ClientMount',
        'elasticfilesystem:ClientWrite',
        'elasticfilesystem:ClientRootAccess',
        'elasticfilesystem:DescribeMountTargets',
        'elasticfilesystem:DescribeFileSystems'
      ],
      resources: [
        `arn:aws:elasticfilesystem:${this.region}:${this.account}:file-system/${efsFileSystem.fileSystemId}`,
        `arn:aws:elasticfilesystem:${this.region}:${this.account}:access-point/${aisProxyAccessPoint.accessPointId}`,
        `arn:aws:elasticfilesystem:${this.region}:${this.account}:access-point/${tileserverAccessPoint.accessPointId}`
      ]
    }));

    // Add S3 permissions for MBTiles download (tileserver-gl)
    const artifactsBucketName = Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ARTIFACTS_BUCKET));
    const artifactsBucketArn = `arn:aws:s3:::${cdk.Token.asString(artifactsBucketName)}`;
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['s3:GetObject'],
      resources: [`${artifactsBucketArn}/*`]
    }));
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['s3:ListBucket'],
      resources: [artifactsBucketArn]
    }));

    // =================
    // DEPLOY CONTAINER SERVICES
    // =================

    const containerServices: { [key: string]: ContainerService } = {};

    // Determine container image strategy
    const usePreBuiltImages = this.node.tryGetContext('usePreBuiltImages') ?? envConfig.docker.usePreBuiltImages;
    
    // Parse image tags from JSON context if provided
    let imageTagsMap: { [key: string]: string } = {};
    const imageTagsJson = this.node.tryGetContext('imageTagsJson');
    if (imageTagsJson) {
      try {
        imageTagsMap = JSON.parse(imageTagsJson);
      } catch (error) {
        throw new Error(`Failed to parse imageTagsJson context: ${error}`);
      }
    }

    // terrain-proxy runs as a Lambda function (see TERRAIN PROXY below), configured under "terrainProxy". Two copies
    // would also fight over the same listener rule, DNS record and CloudFront distribution.
    if (envConfig.containers['terrain-proxy']?.enabled) {
      throw new Error('terrain-proxy now runs as a Lambda function: remove it from "containers" and configure it ' +
        'under "terrainProxy" in cdk.json');
    }

    // Deploy each enabled container
    Object.entries(envConfig.containers).forEach(([containerName, containerConfig]) => {
      if (!containerConfig.enabled) {
        return;
      }

      // Determine container image URI for dual image strategy
      let containerImageUri: string | undefined;
      if (usePreBuiltImages) {
        // Get image tag from JSON context, fallback to individual context, then config
        let imageTag: string | undefined;
        
        if (imageTagsMap[containerName]) {
          imageTag = imageTagsMap[containerName];
        } else {
          // Fallback to individual context variables for backward compatibility
          const contextVarName = containerName.replace(/-([a-z])/g, (match, letter) => letter.toUpperCase()) + 'ImageTag';
          const contextImageTag = this.node.tryGetContext(contextVarName);
          imageTag = (contextImageTag && contextImageTag.trim() !== '') ? contextImageTag : containerConfig.imageTag;
        }
        
        if (!imageTag) {
          throw new Error(`No image tag found for container '${containerName}'. JSON context: ${imageTagsMap[containerName]}, Config: ${containerConfig.imageTag}`);
        }
        
        // Get ECR repository ARN from BaseInfra and extract repository name
        const ecrRepoArn = Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ECR_REPO));
        // Extract repository name from ARN (format: arn:aws:ecr:region:account:repository/name)
        const ecrRepoName = Fn.select(1, Fn.split('/', ecrRepoArn));
        // Image tag already includes utils- prefix from build workflows
        containerImageUri = `${this.account}.dkr.ecr.${this.region}.amazonaws.com/${cdk.Token.asString(ecrRepoName)}:${imageTag}`;
      }

      // Add environment variables for S3 config access
      const environmentVariables: { [key: string]: string } = {};
      if (containerName === 'weather-proxy') {
        environmentVariables.CONFIG_BUCKET = cdk.Token.asString(Fn.select(5, Fn.split(':', configBucketArn)));
        environmentVariables.CONFIG_KEY = 'Utils-Weather-Proxy-Api-Keys.json';
      } else if (containerName === 'ais-proxy') {
        environmentVariables.CONFIG_BUCKET = cdk.Token.asString(Fn.select(5, Fn.split(':', configBucketArn)));
        environmentVariables.CONFIG_KEY = 'Utils-AIS-Proxy-Api-Keys.json';
      } else if (containerName === 'tileserver-gl') {
        environmentVariables.CONFIG_BUCKET = cdk.Token.asString(Fn.select(5, Fn.split(':', configBucketArn)));
        environmentVariables.CONFIG_KEY = 'Utils-TileServer-GL-Api-Keys.json';
        // Add S3 bucket for MBTiles if enabled
        if (containerConfig.mbtiles?.enabled || containerConfig.mbtilesMulti?.enabled) {
          const artifactsBucketName = Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ARTIFACTS_BUCKET));
          environmentVariables.S3_BUCKET = cdk.Token.asString(artifactsBucketName);
        }
      } else if (containerName === 'display-proxy') {
        environmentVariables.CONFIG_BUCKET = cdk.Token.asString(Fn.select(5, Fn.split(':', configBucketArn)));
        environmentVariables.CONFIG_KEY = 'Utils-Display-Proxy-Config.json';
        environmentVariables.SITREP_KEY = 'sitrep/latest.json';
      }

      // Create container service
      const containerService = new ContainerService(this, `${containerName}Service`, {
        environment,
        contextConfig: envConfig,
        containerName,
        containerConfig,
        ecsCluster,
        ecsSecurityGroup: securityGroups.ecs,
        taskRole,
        taskExecutionRole,
        containerImageUri,
        environmentVariables,
        stackNameComponent,
        efsAccessPoint: containerName === 'ais-proxy' ? aisProxyAccessPoint : 
                       containerName === 'tileserver-gl' ? tileserverAccessPoint : undefined,
      });

      containerServices[containerName] = containerService;

      // Add ALB listener rule based on routing type
      if (containerConfig.hostname) {
        // Hostname-based routing with CloudFront
        alb.addHostnameRule(
          containerName,
          containerConfig.hostname,
          containerService.targetGroup,
          containerConfig.priority || 100
        );
        
        // Create CloudFront distribution for tileserver if enabled
        if (containerName === 'tileserver-gl' && envConfig.cloudfront?.tileserver?.enabled) {
          // Create us-east-1 certificate for CloudFront
          const cloudFrontCertificate = new acm.DnsValidatedCertificate(this, 'CloudFrontCertificate', {
            domainName: `${containerConfig.hostname}.${hostedZone.zoneName}`,
            hostedZone,
            region: 'us-east-1',
          });

          // Get API keys from CDK context or use secure defaults
          const apiKeys = this.node.tryGetContext('apiKeys') || [
            // Default keys are generated at deployment time for security
            // Use --context apiKeys='["your-key-1","your-key-2"]' to provide custom keys
          ];

          // Create CloudFront distribution
          const cloudFront = new CloudFront(this, 'TileServerCloudFront', {
            albDomainName: alb.dnsName,
            certificate: cloudFrontCertificate,
            hostedZone,
            hostname: containerConfig.hostname,
            cacheTtl: envConfig.cloudfront.tileserver.cacheTtl,
            apiKeys,
          });

          // Create Route53 records pointing to CloudFront
          new route53.ARecord(this, `${containerName}ARecord`, {
            zone: hostedZone,
            recordName: containerConfig.hostname,
            target: route53.RecordTarget.fromAlias(
              new targets.CloudFrontTarget(cloudFront.distribution)
            ),
          });

          new route53.AaaaRecord(this, `${containerName}AaaaRecord`, {
            zone: hostedZone,
            recordName: containerConfig.hostname,
            target: route53.RecordTarget.fromAlias(
              new targets.CloudFrontTarget(cloudFront.distribution)
            ),
          });

          // Output CloudFront domain
          new cdk.CfnOutput(this, 'CloudFrontDomain', {
            value: cloudFront.domainName,
            description: 'CloudFront distribution domain name',
            exportName: `${id}-CloudFrontDomain`,
          });
        } else {
          // Create Route53 record for hostname (direct ALB)
          new route53.ARecord(this, `${containerName}ARecord`, {
            zone: hostedZone,
            recordName: containerConfig.hostname,
            target: route53.RecordTarget.fromAlias(
              new route53_targets.LoadBalancerTarget(alb.loadBalancer)
            ),
          });

          new route53.AaaaRecord(this, `${containerName}AaaaRecord`, {
            zone: hostedZone,
            recordName: containerConfig.hostname,
            target: route53.RecordTarget.fromAlias(
              new route53_targets.LoadBalancerTarget(alb.loadBalancer)
            ),
          });
        }
      } else if (containerConfig.path) {
        // Path-based routing
        alb.addContainerRule(
          containerName,
          containerConfig.path,
          containerService.targetGroup,
          containerConfig.priority || 100
        );
      }
    });

    // =================
    // TERRAIN PROXY (Lambda behind the ALB, with CloudFront in front) -- see docs/TERRAIN_PROXY.md
    // =================
    // The image comes from the terrain-proxy/ folder of this repository:
    //   - usePreBuiltImages=true (CI, prod): the image is already in ECR, pushed by the build workflows and named by
    //     imageTagsJson["terrain-proxy"].
    //   - usePreBuiltImages=false (manual deploys): the image is built by this deploy.
    // The construct IDs below (listener rule, certificate, CloudFront, DNS records, outputs) are the ones the ECS
    // version used, so a stack that ran terrain-proxy on ECS keeps those resources and only the target changes.
    if (envConfig.terrainProxy?.enabled) {
      const terrainConfig = envConfig.terrainProxy;
      const terrainEcrRepoArn = Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ECR_REPO));
      const terrainProxy = new TerrainProxy(this, 'TerrainProxy', {
        environment,
        config: terrainConfig,
        ...(usePreBuiltImages
          ? {
              ecrRepositoryName: cdk.Token.asString(Fn.select(1, Fn.split('/', terrainEcrRepoArn))),
              // The build workflows add the utils- prefix; "terrain-proxy" is the key they use in imageTagsJson.
              imageTag: imageTagsMap['terrain-proxy'] ?? `utils-terrain-proxy-${terrainConfig.imageTag}`,
            }
          : { sourcePath: path.resolve(__dirname, '..', 'terrain-proxy') }),
        configBucketName: cdk.Token.asString(Fn.select(5, Fn.split(':', configBucketArn))),
        configKey: 'Utils-Terrain-Proxy-Config.json',
        kmsKeyArn: cdk.Token.asString(kmsKeyArn),
        removalPolicy: envConfig.general.removalPolicy === 'DESTROY' ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      });

      alb.addHostnameRule('terrain-proxy', terrainConfig.hostname, terrainProxy.targetGroup, terrainConfig.priority);

      // CloudFront distribution (API key check, one-year tile cache); the certificate must be in us-east-1
      const terrainCfCert = new acm.DnsValidatedCertificate(this, 'TerrainCloudFrontCertificate', {
        domainName: `${terrainConfig.hostname}.${hostedZone.zoneName}`,
        hostedZone,
        region: 'us-east-1',
      });

      const terrainApiKeys = this.node.tryGetContext('apiKeys') || [];

      const terrainCloudFront = new TerrainCloudFront(this, 'TerrainCloudFront', {
        albDomainName: alb.dnsName,
        certificate: terrainCfCert,
        hostedZone,
        hostname: terrainConfig.hostname,
        apiKeys: terrainApiKeys,
      });

      new route53.ARecord(this, 'terrain-proxyARecord', {
        zone: hostedZone,
        recordName: terrainConfig.hostname,
        target: route53.RecordTarget.fromAlias(
          new targets.CloudFrontTarget(terrainCloudFront.distribution)
        ),
      });

      new route53.AaaaRecord(this, 'terrain-proxyAaaaRecord', {
        zone: hostedZone,
        recordName: terrainConfig.hostname,
        target: route53.RecordTarget.fromAlias(
          new targets.CloudFrontTarget(terrainCloudFront.distribution)
        ),
      });

      new cdk.CfnOutput(this, 'TerrainCloudFrontDomain', {
        value: terrainCloudFront.domainName,
        description: 'Terrain CloudFront distribution domain name',
        exportName: `${id}-TerrainCloudFrontDomain`,
      });

      new cdk.CfnOutput(this, 'terrain-proxyUrl', {
        value: `https://${terrainConfig.hostname}.${hostedZone.zoneName}`,
        description: 'terrain-proxy service URL',
        exportName: `${id}-terrain-proxyUrl`,
      });
    }

    // =================
    // DISPLAY CLOUDFRONT (Legacy Lambda+S3 approach — skipped when display-proxy ECS container is enabled)
    // =================

    const displayContainerEnabled = envConfig.containers['display-proxy']?.enabled ?? false;
    if (envConfig.cloudfront?.display?.enabled && !displayContainerEnabled) {
      const displayConfig   = envConfig.cloudfront.display;
      const configBucketName = cdk.Token.asString(Fn.select(5, Fn.split(':', configBucketArn)));

      // us-east-1 certificate required for CloudFront
      const displayCfCert = new acm.DnsValidatedCertificate(this, 'DisplayCloudFrontCertificate', {
        domainName: `${displayConfig.hostname}.${hostedZone.zoneName}`,
        hostedZone,
        region: 'us-east-1',
      });

      const displayCf = new DisplayCloudFront(this, 'DisplayCloudFront', {
        certificate:       displayCfCert,
        hostedZone,
        hostname:          displayConfig.hostname,
        configBucketName,
        kmsKeyArn:         cdk.Token.asString(kmsKeyArn),
        removalPolicy:     envConfig.general.removalPolicy === 'DESTROY'
                             ? RemovalPolicy.DESTROY
                             : RemovalPolicy.RETAIN,
      });

      new cdk.CfnOutput(this, 'DisplayCloudFrontDomain', {
        value:       displayCf.domainName,
        description: 'Display CloudFront distribution domain name',
        exportName:  `${id}-DisplayCloudFrontDomain`,
      });

      new cdk.CfnOutput(this, 'DisplayUrl', {
        value:       `https://${displayConfig.hostname}.${hostedZone.zoneName}`,
        description: 'Display web app URL',
        exportName:  `${id}-DisplayUrl`,
      });
    }

    // =================
    // SITREP LAMBDA (Component 1 — scheduled AI SitRep generator)
    // =================
    // Reuses the display-proxy S3 config (cloudtak_url/token/layers) and
    // writes sitrep/latest.json to the same bucket for display-proxy
    // for display-proxy to serve via GET /api/sitrep. See display-proxy/README.md ("SitRep" section).
    if (envConfig.sitrep?.enabled && displayContainerEnabled) {
      const configBucketName = cdk.Token.asString(Fn.select(5, Fn.split(':', configBucketArn)));
      const sitrepConfigBucket = s3.Bucket.fromBucketName(this, 'SitRepConfigBucket', configBucketName);

      const sitrepLambda = new SitRepLambda(this, 'SitRepLambda', {
        configBucket: sitrepConfigBucket,
        kmsKeyArn: cdk.Token.asString(kmsKeyArn),
        configKey: 'Utils-Display-Proxy-Config.json',
        modelId: envConfig.sitrep.modelId,
        bedrockRegion: envConfig.sitrep.bedrockRegion,
        scheduleIntervalMinutes: envConfig.sitrep.scheduleIntervalMinutes,
        removalPolicy: envConfig.general.removalPolicy === 'DESTROY' ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      });

      new cdk.CfnOutput(this, 'SitRepLambdaArn', {
        value: sitrepLambda.fn.functionArn,
        description: 'SitRep generator Lambda ARN',
        exportName: `${id}-SitRepLambdaArn`,
      });
    }

    // =================
    // SAR ENGINE (Lambda behind the ALB, plus a monthly OSM refresh) -- see docs/SAR_ENGINE.md
    // =================
    // Off unless sarEngine.enabled is true. Enabling needs the data uploaded under sarEngine.dataPrefix and an image,
    // built from the sar-engine/ folder of this repository:
    //   - usePreBuiltImages=true (CI, prod): the image is already in ECR, pushed by the build workflows and named by
    //     imageTagsJson["sar-engine"].
    //   - usePreBuiltImages=false (manual deploys): the image is built by this deploy from sar-engine/, as for the
    //     other containers. --context sarEngineSourcePath=<dir> builds from another checkout instead.
    if (envConfig.sarEngine?.enabled) {
      const sarConfig = envConfig.sarEngine;
      const ecrRepoArn = Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ECR_REPO));
      const sarSourcePathContext = this.node.tryGetContext('sarEngineSourcePath');
      const sarSourcePathOverride = typeof sarSourcePathContext === 'string' && sarSourcePathContext.trim() !== ''
        ? sarSourcePathContext.trim() : undefined;
      if (sarSourcePathOverride && usePreBuiltImages) {
        throw new Error('sarEngineSourcePath builds the SAR engine image during deploy, so it needs usePreBuiltImages=false. ' +
          'Remove it, or remove --context usePreBuiltImages=true.');
      }
      // Built by this deploy from the vendored sar-engine/ folder unless the image comes pre-built from ECR.
      const sarSourcePath = usePreBuiltImages ? undefined : (sarSourcePathOverride ?? path.resolve(__dirname, '..', 'sar-engine'));
      if (usePreBuiltImages && !imageTagsMap['sar-engine']) {
        cdk.Annotations.of(this).addWarning(
          'usePreBuiltImages is true but imageTagsJson does not name "sar-engine": the SAR engine functions point at the ' +
          'placeholder tag utils-sar-engine-<imageTag>, which the build workflows do not push (they add a hash of the engine ' +
          'code). Deploy through the workflows, or pass imageTagsJson with the tag the build step printed.');
      }
      // "sar-engine" is the key the build workflows use in imageTagsJson.
      const sarImageTag = imageTagsMap['sar-engine'] ?? `utils-sar-engine-${sarConfig.imageTag}`;
      const sarEngine = new SarEngine(this, 'SarEngine', {
        config: sarConfig,
        ...(sarSourcePath
          ? { sourcePath: sarSourcePath }
          : { ecrRepositoryName: cdk.Token.asString(Fn.select(1, Fn.split('/', ecrRepoArn))), imageTag: sarImageTag }),
        dataBucketName: cdk.Token.asString(artifactsBucketName),
        configBucketName: cdk.Token.asString(Fn.select(5, Fn.split(':', configBucketArn))),
        kmsKeyArn: cdk.Token.asString(kmsKeyArn),
        removalPolicy: envConfig.general.removalPolicy === 'DESTROY' ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      });
      alb.addContainerRule('sar-engine', sarConfig.path, sarEngine.targetGroup, sarConfig.priority);

      new cdk.CfnOutput(this, 'SarEngineUrl', {
        value: `https://${alb.utilsFqdn}${sarConfig.path}`,
        description: 'SAR engine base URL (POST travel-time, GET health)',
        exportName: `${id}-SarEngineUrl`,
      });
      new cdk.CfnOutput(this, 'SarEngineDataLocation', {
        value: sarEngine.dataLocation,
        description: 'Where the SAR engine data (land cover raster, OSM snapshots) must be uploaded',
        exportName: `${id}-SarEngineDataLocation`,
      });
      new cdk.CfnOutput(this, 'SarEngineRefreshFunction', {
        value: sarEngine.refreshFn.functionName,
        description: 'Invoke this function to refresh the OpenStreetMap snapshot outside the monthly schedule',
        exportName: `${id}-SarEngineRefreshFunction`,
      });
      new cdk.CfnOutput(this, 'SarEngineAlertsTopicArn', {
        value: sarEngine.alertsTopic.topicArn,
        description: 'Subscribe to this SNS topic to receive refresh-failure alarms (no subscribers by default)',
        exportName: `${id}-SarEngineAlertsTopicArn`,
      });
    }

    // =================
    // STACK OUTPUTS
    // =================

    // Utils URL
    new cdk.CfnOutput(this, 'UtilsUrl', {
      value: `https://${alb.utilsFqdn}`,
      description: 'Utils base URL',
      exportName: `${id}-UtilsUrl`,
    });

    // Load Balancer DNS Name
    new cdk.CfnOutput(this, 'LoadBalancerDnsName', {
      value: alb.dnsName,
      description: 'Application Load Balancer DNS Name',
      exportName: `${id}-LoadBalancerDnsName`,
    });

    // Container service URLs
    Object.entries(envConfig.containers).forEach(([containerName, containerConfig]) => {
      if (!containerConfig.enabled) {
        return;
      }

      let serviceUrl: string;
      if (containerConfig.hostname) {
        serviceUrl = `https://${containerConfig.hostname}.${hostedZone.zoneName}`;
      } else if (containerConfig.path) {
        serviceUrl = `https://${alb.utilsFqdn}${containerConfig.path}`;
      } else {
        return; // Skip if neither hostname nor path is defined
      }

      new cdk.CfnOutput(this, `${containerName}Url`, {
        value: serviceUrl,
        description: `${containerName} service URL`,
        exportName: `${id}-${containerName}Url`,
      });
    });

    // Utils FQDN
    new cdk.CfnOutput(this, 'UtilsFqdn', {
      value: alb.utilsFqdn,
      description: 'Utils fully qualified domain name',
      exportName: `${id}-UtilsFqdn`,
    });
  }
}